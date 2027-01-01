import { recordEdit } from "@/lib/reports/record-edit";
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { ownRecords } from "@/lib/auth/own-records";
import { withCurrentEquipment } from "@/lib/reports/report-equipment-response";
import { apiError, fromException } from "@/lib/api-errors";
import { moneySafe } from "@/lib/auth/redact-money";
import {
  hasPaidBasePlan,
  requirePaidBasePlan,
} from "@/lib/billing/paid-base-plan";

// POST - Save tier responses (Tier 1, 2, or 3)
export async function POST(request: NextRequest) {
  try {
    const session = await getServerSession(authOptions);

    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }

    const user = await prisma.user.findUnique({
      where: { id: session.user.id },
    });

    if (!user) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "User not found",
        status: 404,
      });
    }

    const { reportId, tier, responses } = await request.json();

    if (!reportId || !tier || !responses) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Report ID, tier, and responses are required",
        status: 400,
      });
    }

    if (![1, 2, 3].includes(tier)) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Tier must be 1, 2, or 3",
        status: 400,
      });
    }

    if (tier >= 2) {
      const paidGate = await requirePaidBasePlan(request, session.user.id);
      if (paidGate) return paidGate;
    }

    // Verify report belongs to user
    const report = await prisma.report.findUnique({
      where: { id: reportId, ...(await ownRecords(user.id)) },
    });

    if (!report) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Report not found",
        status: 404,
      });
    }

    // Update the appropriate tier field
    const updateData: any = {};
    if (tier === 1) {
      updateData.tier1Responses = JSON.stringify(responses);
      if (!report.reportDepthLevel && (await hasPaidBasePlan(session.user.id))) {
        updateData.reportDepthLevel = "Enhanced";
      }
    } else if (tier === 2) {
      updateData.tier2Responses = JSON.stringify(responses);
    } else if (tier === 3) {
      updateData.tier3Responses = JSON.stringify(responses);
      updateData.reportDepthLevel = "Optimised";
    }

    const updatedReport = await prisma.report.update({
      where: { id: reportId },
      data: { ...updateData, ...(await recordEdit(user.id, report)) },
    });

    return NextResponse.json({
      // RA-8494: the saved report carries its money; a technician gets it without.
      report: await moneySafe(session, await withCurrentEquipment(updatedReport)),
      message: `Tier ${tier} responses saved successfully`,
    });
  } catch (error) {
    return fromException(request, error, { stage: "save-tier-responses" });
  }
}
