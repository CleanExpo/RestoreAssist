/**
 * GET /api/inspections/[id]/client-claim-pack — the claim pack the restorer
 * gives their client (see lib/exports/client-claim-pack.ts).
 *
 * A direct download, built on request: no stored copy, no share link, and
 * nothing sent anywhere. It holds invoices, so only an owner or manager of the
 * business that can read the job may download it.
 */
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { apiError, fromException } from "@/lib/api-errors";
import { assertInspectionReadable } from "@/lib/auth/assert-tenancy";
import { canSeeMoney } from "@/lib/auth/redact-money";
import { resolveUserGstTreatment } from "@/lib/gst/resolve-user-gst";
import { buildClientClaimPack } from "@/lib/exports/client-claim-pack";

export const maxDuration = 120;

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return apiError(request, {
      code: "UNAUTHORIZED",
      message: "Unauthorized",
      status: 401,
    });
  }
  const { id } = await params;
  const tenancy = await assertInspectionReadable(session, id);
  if (!tenancy.ok) {
    return apiError(request, {
      code: tenancy.status === 401 ? "UNAUTHORIZED" : "NOT_FOUND",
      message: tenancy.reason,
      status: tenancy.status,
    });
  }
  if (!(await canSeeMoney(session))) {
    return apiError(request, {
      code: "FORBIDDEN",
      message:
        "The claim pack includes your invoices, so only an owner or manager can download it",
      status: 403,
    });
  }
  try {
    const { country } = await resolveUserGstTreatment(tenancy.data.userId);
    const pack = await buildClientClaimPack(id, country);
    return new NextResponse(new Uint8Array(pack.buffer), {
      status: 200,
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="${pack.fileName}"`,
        "Cache-Control": "private, no-store",
        "X-Robots-Tag": "noindex, nofollow",
      },
    });
  } catch (error) {
    return fromException(request, error, { stage: "client-claim-pack" });
  }
}
