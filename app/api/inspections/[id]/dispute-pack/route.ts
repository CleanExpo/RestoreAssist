import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { ownsRecord } from "@/lib/auth/own-records";
import { canSeeMoney } from "@/lib/auth/redact-money";
import { generateDisputePack } from "@/lib/dispute-pack";
import { notStored, withIdempotency } from "@/lib/idempotency";
import { apiError, fromException } from "@/lib/api-errors";
import {
  DISPUTE_PACK_INSPECTION_STATUSES,
  inspectionStatusAllowsDisputePack,
} from "@/lib/inspections/active-status";

/**
 * POST /api/inspections/[id]/dispute-pack
 *
 * Generates a Dispute Defence Pack PDF for a submitted, invoiced or closed
 * inspection (states owned by lib/inspections/active-status.ts).
 * The PDF contains all evidence, moisture readings, scope of works,
 * and IICRC S500:2021 citations for insurance dispute resolution.
 *
 * Auth: getServerSession (CLAUDE.md Rule 1)
 * Response: PDF stream with Content-Disposition attachment header.
 */
export async function POST(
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
  const userId = session.user.id;
  const { id } = await params;

  // RA-1266: dispute-pack PDF generation is expensive (evidence
  // aggregation + pdf-lib rendering). Pending-slot guard blocks
  // double-runs. A later retry makes the pack again (see notStored),
  // and the ledger name keeps out any pack an earlier version stored.
  return withIdempotency(request, `${userId}:fresh-file`, async () => {
    // Every answer is made again on a retry with the same key: a refusal goes by
    // where the job is now, and a file can't be kept as text.
    return notStored(await makePack());
  });

  async function makePack(): Promise<NextResponse> {
    try {
      const inspection = await prisma.inspection.findUnique({
        where: { id },
        select: {
          id: true,
          inspectionNumber: true,
          status: true,
          userId: true,
          createdAt: true,
        },
      });

      if (!inspection) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "Inspection not found",
          status: 404,
        });
      }

      if (!(await ownsRecord(userId, inspection))) {
        return apiError(request, {
          code: "FORBIDDEN",
          message: "Forbidden",
          status: 403,
        });
      }

      if (!inspectionStatusAllowsDisputePack(inspection.status)) {
        return apiError(request, {
          code: "VALIDATION",
          message: `Dispute pack can only be generated for inspections with status ${DISPUTE_PACK_INSPECTION_STATUSES.join(", ")}. Current status: ${inspection.status}`,
          status: 400,
        });
      }

      const pdfBytes = await generateDisputePack(id, userId, prisma, {
        prices: await canSeeMoney(session),
      });

      const filename = `dispute-pack-${inspection.inspectionNumber}.pdf`;

      return new NextResponse(Buffer.from(pdfBytes), {
        headers: {
          "Content-Type": "application/pdf",
          "Content-Disposition": `attachment; filename="${filename}"`,
          "Content-Length": String(pdfBytes.length),
        },
      });
    } catch (error: unknown) {
      return fromException(request, error, {
        stage: "inspection-dispute-pack",
      });
    }
  }
}
