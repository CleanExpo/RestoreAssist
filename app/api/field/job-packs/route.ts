/**
 * Gap 2 (17/12/2026) — offline packs for jobs a technician can open with no
 * signal.
 *
 * GET /api/field/job-packs?ids=a,b,c
 *
 * For each job id the caller may read (the same reach as opening the job),
 * the little a technician needs on site: the job number, address and status,
 * the reading locations already used, and the latest readings. No prices, no
 * client contact details. Ids the caller cannot read are left out, never
 * reported, so this cannot be used to probe for jobs.
 *
 * The device keeps the answer in IndexedDB under the signed-in account
 * (lib/offline/job-pack.ts). This route sets no-store so no shared cache
 * holds it.
 */
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { apiError, fromException } from "@/lib/api-errors";
import { assertInspectionReadable } from "@/lib/auth/assert-tenancy";

const MAX_PACKS = 20;
const RECENT_READINGS = 20;
const LOCATIONS = 40;

export async function GET(request: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, { code: "UNAUTHORIZED", message: "Unauthorized", status: 401 });
    }
    const ids = [
      ...new Set(
        (request.nextUrl.searchParams.get("ids") ?? "")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    ];
    if (ids.length === 0 || ids.length > MAX_PACKS) {
      return apiError(request, {
        code: "VALIDATION",
        message: `Ask for 1 to ${MAX_PACKS} jobs`,
        status: 400,
      });
    }

    const readable: string[] = [];
    for (const id of ids) {
      const t = await assertInspectionReadable(session, id);
      if (t.ok) readable.push(id);
    }

    const packs = await Promise.all(
      readable.map(async (id) => {
        const job = await prisma.inspection.findFirst({
          where: { id },
          select: { id: true, inspectionNumber: true, propertyAddress: true, status: true },
        });
        if (!job) return null;
        const readings = await prisma.moistureReading.findMany({
          where: { inspectionId: id, invalidatedAt: null },
          orderBy: { recordedAt: "desc" },
          take: RECENT_READINGS,
          select: {
            location: true,
            surfaceType: true,
            moistureLevel: true,
            depth: true,
            unit: true,
            recordedAt: true,
          },
        });
        const locations = [...new Set(readings.map((r) => r.location))].slice(0, LOCATIONS);
        return {
          ...job,
          locations,
          recentReadings: readings.map((r) => ({
            ...r,
            recordedAt: r.recordedAt.toISOString(),
          })),
        };
      }),
    );

    const res = NextResponse.json({
      data: { packs: packs.filter(Boolean), fetchedAt: new Date().toISOString() },
    });
    res.headers.set("Cache-Control", "no-store");
    return res;
  } catch (error) {
    return fromException(request, error, { stage: "field-job-packs" });
  }
}
