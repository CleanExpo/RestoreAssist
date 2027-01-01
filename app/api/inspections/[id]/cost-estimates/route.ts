/**
 * Cost estimates for an inspection.
 *
 * GET  — list CostEstimate rows
 * POST — generate from selected scope items via estimateCosts (replaces prior rows)
 */

import { isBlockedResult } from "@/lib/pricing/blocked-line";
import { blockedPricingResponse } from "@/lib/pricing/blocked-line-response";
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import {
  blockedEstimatePricing,
  estimateCosts,
  nothingPriced,
  resolveInspectionRates,
} from "@/lib/nir-cost-estimation";
import { buildEstimateLines } from "@/lib/estimate-lines";
import { lockForPricing } from "@/lib/estimate-lock";
import { PRE_ESTIMATE_INSPECTION_STATUSES } from "@/lib/inspections/active-status";
import { apiError, fromException } from "@/lib/api-errors";
import { z } from "zod";
import { notifyClientStepChange } from "@/lib/pulse/notify-client-change";
import { assertMoneyViewer } from "@/lib/auth/redact-money";
import { resolveInspectionFinancialReach } from "@/lib/auth/assert-tenancy";
import { ownRecords } from "@/lib/auth/own-records";

const postSchema = z.object({
  /** Left out or true, the estimate is made again. False keeps the one there is. */
  replace: z.boolean().optional().default(true),
});

/** What the saved lines come to, the project manager's charge included. */
function totals(lines: Array<{ subtotal: number; contingency: number | null; total: number }>) {
  const sum = (amount: (line: (typeof lines)[number]) => number) =>
    lines.reduce((cents, line) => cents + Math.round(amount(line) * 100), 0) / 100;
  return {
    subtotal: sum((line) => line.subtotal),
    contingency: sum((line) => line.contingency ?? 0),
    total: sum((line) => line.total),
  };
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }
    // RA-8494: prices only for a caller who may see money (never a technician).
    const priceGate = await assertMoneyViewer(session);
    if (!priceGate.ok) {
      return apiError(request, {
        code: priceGate.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN",
        message: priceGate.reason,
        status: priceGate.status,
      });
    }

    const { id } = await params;
    // D-023: prices are read with the financial reach (the owner, or a manager
    // of the organisation) on top of the money gate above (RA-8734).
    const reach = await resolveInspectionFinancialReach(session);
    if (!reach.ok) {
      return apiError(request, {
        code: reach.status === 401 ? "UNAUTHORIZED" : "NOT_FOUND",
        message: reach.reason,
        status: reach.status,
      });
    }
    const inspection = await prisma.inspection.findFirst({
      where: { AND: [{ id }, reach.data] },
      select: { id: true },
    });
    if (!inspection) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Inspection not found",
        status: 404,
      });
    }

    const costEstimates = await prisma.costEstimate.findMany({
      where: { inspectionId: id },
      orderBy: { createdAt: "asc" },
    });

    return NextResponse.json({ costEstimates });
  } catch (error) {
    return fromException(request, error, { stage: "cost-estimates-get" });
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }
    // RA-8494: prices only for a caller who may see money (never a technician).
    const priceGate = await assertMoneyViewer(session);
    if (!priceGate.ok) {
      return apiError(request, {
        code: priceGate.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN",
        message: priceGate.reason,
        status: priceGate.status,
      });
    }

    const { id } = await params;
    const inspection = await prisma.inspection.findFirst({
      where: { id, ...(await ownRecords(session.user.id)) },
      select: {
        id: true,
        status: true,
        propertyPostcode: true,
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

    // No body at all is fine. One that can't be read isn't a yes to replacing.
    const sent = await request.text();
    let raw: unknown = {};
    try {
      if (sent.trim()) raw = JSON.parse(sent);
    } catch {
      raw = null;
    }
    const parsed = postSchema.safeParse(raw);
    if (!parsed.success) {
      return apiError(request, {
        code: "VALIDATION",
        message: "replace must be true or false, or be left out",
        status: 400,
      });
    }
    const { replace } = parsed.data;

    const region =
      inspection.propertyPostcode?.length >= 4
        ? null // state not on Inspection; NRPG midpoints don't need it
        : null;

    const pricing = await resolveInspectionRates(
      session.user.id,
      inspection.createdAt,
    );
    if (!pricing.ok) {
      return apiError(request, {
        code: "FORBIDDEN",
        message: "This inspection's business could not be confirmed.",
        status: 403,
      });
    }

    // Submitting the job prices it too. Whoever is second waits, and replaces
    // the first one's lines rather than adding to them.
    const outcome = await prisma.$transaction(async (tx) => {
      await lockForPricing(tx, id);
      const saved = () => tx.costEstimate.findMany({
        where: { inspectionId: id },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      });
      // The project manager's charge is the business's own line, not a price.
      const prices = { inspectionId: id, OR: [{ lineKind: null }, { lineKind: { not: "SPM" } }] };
      if (!replace && (await tx.costEstimate.count({ where: prices })) > 0) {
        return { kept: await saved() };
      }
      // What is changed after the scope is read is newer than its lines.
      const createdAt = new Date();
      const scopeItems = await tx.scopeItem.findMany({
        where: { inspectionId: id, isSelected: true },
        select: {
          id: true,
          itemType: true,
          description: true,
          quantity: true,
          unit: true,
          specification: true,
          justification: true,
          areaId: true,
          roomId: true,
          sketchRoomId: true,
        },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      });
      if (scopeItems.length === 0) {
        return { refused: "Select at least one scope item before generating a cost estimate" };
      }
      const costEstimate = await estimateCosts(scopeItems, region, pricing.rates, null);
      // RA-8281 (B2): a line whose price-list rate is not set is shown as a
      // blocked line, and the total is not available. Nothing is saved and the
      // inspection's status does not move.
      if (isBlockedResult(costEstimate)) return { blocked: costEstimate };
      // Unpriced item types now come back as $0 warning lines (RA-7708), so
      // count priced lines: an estimate with nothing priced is still rejected.
      if (nothingPriced(costEstimate)) {
        return {
          refused:
            "No priced lines could be generated from the selected scope items. Check item types against the pricing catalog.",
        };
      }

      await tx.costEstimate.deleteMany({ where: prices });

      await tx.costEstimate.createMany({
        data: buildEstimateLines(costEstimate).map((line) => ({
          inspectionId: id,
          createdAt,
          ...line,
        })),
      });
      const costEstimates = await saved();

      // Advance status when still pre-estimate (don't regress later states).
      await tx.inspection.updateMany({
        where: { id, status: { in: [...PRE_ESTIMATE_INSPECTION_STATUSES] } },
        data: { status: "ESTIMATED" },
      });

      await tx.auditLog.create({
        data: {
          inspectionId: id,
          action: "Cost estimates generated",
          entityType: "CostEstimate",
          userId: session.user.id,
          changes: JSON.stringify({
            itemCount: costEstimate.items.length,
            total: totals(costEstimates).total,
            pricingSource: costEstimate.pricingSource,
          }),
        },
      });

      return { costEstimate, costEstimates };
    });
    if (outcome.refused !== undefined) {
      return apiError(request, { code: "VALIDATION", message: outcome.refused, status: 400 });
    }
    if (outcome.blocked) return blockedPricingResponse(blockedEstimatePricing(outcome.blocked));
    if (outcome.kept) {
      return NextResponse.json({ costEstimates: outcome.kept, summary: totals(outcome.kept) });
    }
    const { costEstimate, costEstimates } = outcome;

    void notifyClientStepChange({ inspectionId: id, fromStatus: inspection.status });

    return NextResponse.json(
      {
        costEstimates,
        summary: {
          ...totals(costEstimates),
          pricingSource: costEstimate.pricingSource,
          nrpgCompliant: costEstimate.nrpgCompliant,
        },
      },
      { status: 201 },
    );
  } catch (error) {
    return fromException(request, error, { stage: "cost-estimates-post" });
  }
}
