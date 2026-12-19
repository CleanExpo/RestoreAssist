import { NextRequest } from "next/server";
import { getServerSession } from "next-auth";
import { createReadStream, createWriteStream, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { applyRateLimit } from "@/lib/rate-limiter";
import { apiError, fromException } from "@/lib/api-errors";
import { resolveTotalsReach } from "@/lib/auth/assert-tenancy";
import { reportError } from "@/lib/observability";
import { createZipArchive } from "@/lib/exports/create-zip-archive";
import {
  exportReadme,
  fetchPhotoWithinLimits,
  writeBusinessExport,
  type BusinessExportDb,
} from "@/lib/exports/business-export";
import { readEnv } from "@/lib/env";

export const runtime = "nodejs";

/**
 * GET /api/business/export[?photos=0]
 *
 * The business owner downloads everything the business holds: clients,
 * reports and estimates, inspections with readings, appointments and photo
 * files, invoices with line items, payments and credit notes. One ZIP,
 * streamed as it is built, with no record cap (lib/exports/business-export.ts).
 *
 * Who: the owner of the organisation (Organization.ownerId), or an account
 * that belongs to no organisation (a sole trader owns their own business).
 * A member who is not the owner is refused: the client list and prices are
 * the business's, not each employee's.
 *
 * Always allowed, deliberately: this route checks no subscription, add-on or
 * licence. A business whose plan has lapsed can still take its data away
 * (the self-host licence promise, PR #2900). The guard test
 * __tests__/route.test.ts fails if a billing gate is imported here.
 *
 * Limits: 2 exports per person per hour.
 */
const EXPORTS_PER_HOUR = 2;

export async function GET(request: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
    const userId = session?.user?.id;
    if (!userId) {
      return apiError(request, { code: "UNAUTHORIZED", message: "Unauthorized", status: 401 });
    }

    const limited = await applyRateLimit(request, {
      windowMs: 60 * 60 * 1000,
      maxRequests: EXPORTS_PER_HOUR,
      prefix: "business-export",
      key: userId,
    });
    if (limited) return limited;

    // Read from the database, never the session claim: a role or membership
    // change does not rewrite the JWT.
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { organizationId: true },
    });
    if (!user) {
      return apiError(request, { code: "UNAUTHORIZED", message: "Unauthorized", status: 401 });
    }
    if (user.organizationId) {
      const org = await prisma.organization.findFirst({
        where: { id: user.organizationId, ownerId: userId },
        select: { id: true },
      });
      if (!org) {
        return apiError(request, {
          code: "FORBIDDEN",
          message: "Only the business owner can export the whole business.",
          status: 403,
        });
      }
    }

    const reach = await resolveTotalsReach<object>(session, "read-financial");
    if (!reach.ok) {
      return apiError(request, { code: "FORBIDDEN", message: reach.reason, status: reach.status });
    }

    const includePhotos = request.nextUrl.searchParams.get("photos") !== "0";
    const extraHosts: string[] = [];
    const storage = readEnv("NEXT_PUBLIC_SUPABASE_URL");
    if (storage) {
      try {
        extraHosts.push(new URL(storage).hostname);
      } catch {
        // An unreadable storage URL adds no host.
      }
    }

    const archive = createZipArchive({ zlib: { level: 6 } });
    const out = new PassThrough();
    archive.pipe(out);

    // JSON-lines files go to a private temporary folder and join the archive at
    // the end, so memory stays flat however large the business is. Photos go
    // straight into the archive as they are fetched.
    const dir = mkdtempSync(join(tmpdir(), "business-export-"));
    const files = new Map<string, ReturnType<typeof createWriteStream>>();
    const sink = {
      line(file: string, row: Record<string, unknown>) {
        let ws = files.get(file);
        if (!ws) {
          ws = createWriteStream(join(dir, file));
          files.set(file, ws);
        }
        ws.write(`${JSON.stringify(row)}\n`);
      },
      file(name: string, data: Buffer) {
        archive.append(data, { name });
      },
    };

    const startedAt = new Date();
    void (async () => {
      try {
        const { counts, missingPhotos } = await writeBusinessExport(
          prisma as unknown as BusinessExportDb,
          sink,
          {
            reach: reach.data,
            includePhotos,
            fetchPhoto: (url) => fetchPhotoWithinLimits(url, { extraHosts }),
          },
        );
        for (const [file, ws] of files) {
          await new Promise<void>((done, fail) => {
            ws.end(() => done());
            ws.on("error", fail);
          });
          archive.append(createReadStream(join(dir, file)), { name: file });
        }
        if (missingPhotos.length > 0) {
          archive.append(missingPhotos.join("\n"), { name: "MISSING-PHOTOS.txt" });
        }
        archive.append(exportReadme(counts, missingPhotos.length, startedAt), {
          name: "README.txt",
        });
      } catch (error) {
        reportError(error, { route: "/api/business/export", stage: "build" });
        archive.append(
          "The export stopped before it finished. Nothing above this file is incomplete, but records after it are missing. Please try again.",
          { name: "EXPORT-INCOMPLETE.txt" },
        );
      } finally {
        try {
          await archive.finalize();
        } catch (error) {
          reportError(error, { route: "/api/business/export", stage: "finalize" });
          out.destroy(error instanceof Error ? error : new Error(String(error)));
        }
        out.on("close", () => rmSync(dir, { recursive: true, force: true }));
        out.on("end", () => rmSync(dir, { recursive: true, force: true }));
      }
    })();

    const stamp = startedAt.toISOString().slice(0, 10);
    return new Response(Readable.toWeb(out) as unknown as ReadableStream, {
      status: 200,
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="business-export-${stamp}.zip"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    return fromException(request, error, { stage: "business-export" });
  }
}
