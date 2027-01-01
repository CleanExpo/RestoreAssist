/**
 * POST /api/integrations/nir-sync
 *
 * Trigger NIR sync to all connected integrations (or a specific one).
 *
 * Body: { reportId: string, targetIntegrationId?: string, sendAgain?: string }
 *
 * A job goes to each system once. Sending it again answers with the first
 * delivery, unless `sendAgain` says that another is wanted. It is a new id for
 * each decision to send again, so repeating the request doesn't make a third.
 *
 * Schema field mapping (verified against prisma/schema.prisma):
 *   report.hazardType              → damageType (WATER/FIRE/MOULD/GENERAL)
 *   report.claimReferenceNumber    → insuranceClaim
 *   report.technicianName          → technician
 *   report.waterCategory           → waterCategory (IICRC S500 field)
 *   report.waterClass              → waterClass (IICRC S500 field)
 *   report.inspection.scopeItems   → scope items (NOT report.scopeItems)
 *   report.inspection.costEstimates → financial totals
 *   scopeItem.justification        → iicrcRef
 */

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { ownsRecord } from "@/lib/auth/own-records";
import { apiError, fromException } from "@/lib/api-errors";
import {
  syncNIRToAllConnectedIntegrations,
  syncNIRToSpecificIntegration,
  type NIRJobPayload,
} from "@/lib/integrations/nir-sync-orchestrator";
import { resolveUserGstTreatment } from "@/lib/gst/resolve-user-gst";
import { computeGstCents } from "@/lib/gst-rules";
import { reportState } from "@/lib/report-state";
import { WORK_OVER_INSPECTION_STATUSES } from "@/lib/inspections/active-status";
import { matchEstimate } from "@/lib/estimate-scope-match";

const syncRequest = z.object({
  reportId: z.string().trim().min(1),
  /** Left out, the job goes to every connected system. A blank one names none. */
  targetIntegrationId: z.string().trim().min(1).optional(),
  /** An id for one decision to send a job once more that was, or may have been, sent. */
  sendAgain: z.string().trim().min(8).max(100).optional(),
});

export async function POST(request: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id)
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });

    const body = syncRequest.safeParse(await request.json().catch(() => null));
    if (!body.success)
      return apiError(request, {
        code: "VALIDATION",
        message:
          "reportId required, targetIntegrationId must name one integration or be left out, and sendAgain must be a new id of 8 to 100 characters or be left out",
        status: 400,
      });
    const { reportId, targetIntegrationId, sendAgain } = body.data;

    const report = await prisma.report.findUnique({
      where: { id: reportId },
      include: {
        client: true,
        inspection: {
          include: {
            scopeItems: { where: { isSelected: true } },
            costEstimates: { orderBy: [{ createdAt: "asc" }, { id: "asc" }] },
            classifications: {
              where: { isFinal: true },
              take: 1,
              orderBy: { createdAt: "desc" },
            },
          },
        },
      },
    });

    if (!report)
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Report not found",
        status: 404,
      });
    if (!(await ownsRecord(session.user.id, report)))
      return apiError(request, {
        code: "FORBIDDEN",
        message: "Forbidden",
        status: 403,
      });

    const inspection = report.inspection;
    // Connected field-service systems record this as a completed job date.
    // For a linked job the inspection's attendance is authoritative: older
    // reports may carry a generated inspectionDate even when nobody attended.
    // A report without a linked job may use its explicitly recorded dates.
    const inspectionDate = inspection
      ? inspection.inspectionDate
      : report.technicianAttendanceDate ?? report.inspectionDate;
    if (!inspectionDate) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Record the inspection attendance date before syncing this job",
        status: 422,
      });
    }
    const classification = inspection?.classifications?.[0];
    const costEstimates = inspection?.costEstimates ?? [];
    // The prices are a copy made when the estimate was generated. Another system
    // keeps what it is sent, so it is only sent an estimate of the work as it is
    // selected now: nothing taken off, changed, added or counted twice since.
    const estimate = matchEstimate(costEstimates, inspection?.scopeItems ?? []);
    if (costEstimates.length > 0 && !estimate.current) {
      return apiError(request, {
        code: "CONFLICT",
        message:
          "The scope of works has changed since the cost estimate was saved. Generate the cost estimate again, then sync this job.",
        status: 409,
      });
    }
    const contingencyExGST = costEstimates.reduce(
      (sum, line) => sum + Math.round((line.contingency ?? 0) * 100),
      0,
    );

    // Sum cost estimates. All CostEstimate money columns are Float (dollars),
    // ex-GST. RA-7725: since RA-7708 the contingency is its own row (subtotal
    // 0, amount in contingency and total), so it belongs in the ex-GST base.
    // Treating the total as inc-GST booked the contingency as tax.
    const estimatedExGST = costEstimates.reduce(
      (sum, line) => sum + Math.round((line.subtotal ?? 0) * 100),
      contingencyExGST,
    );
    const gstTreatment = await resolveUserGstTreatment(session.user.id);

    // An estimate that comes to nothing although its lines carry a price doesn't
    // add up, and neither $0 nor an older amount is what it says.
    if (
      estimatedExGST === 0 &&
      [
        (line: (typeof costEstimates)[number]) => line.total ?? 0,
        (line: (typeof costEstimates)[number]) => (line.rate ?? 0) * (line.quantity ?? 0),
      ].some((amount) => Math.round(costEstimates.reduce((sum, line) => sum + amount(line), 0) * 100) !== 0)
    ) {
      return apiError(request, {
        code: "CONFLICT",
        message:
          "The saved cost estimate comes to $0 although its lines have prices. Generate the cost estimate again, then sync this job.",
        status: 409,
      });
    }
    // An amount recorded on the report has no lines behind it, and may already
    // include GST. Sent on, it would be a total over lines that come to $0.
    if (costEstimates.length === 0 && (report.totalCost ?? 0) !== 0) {
      return apiError(request, {
        code: "CONFLICT",
        message:
          "This job has a total but no itemised cost estimate. Generate the cost estimate from the job, then sync it.",
        status: 409,
      });
    }
    const totalExGST = estimatedExGST;
    const gstAmount = computeGstCents(totalExGST, gstTreatment.country);
    const totalIncGST = totalExGST + gstAmount;

    const payload: NIRJobPayload = {
      reportId: report.id,
      country: gstTreatment.country,
      currency: gstTreatment.currency,
      clientId: report.client?.id,
      clientName: report.client?.name ?? report.clientName,
      clientEmail: report.client?.email ?? undefined,
      clientPhone: report.client?.phone ?? undefined,
      clientAddress: report.client?.address ?? undefined,
      propertyAddress: report.propertyAddress,
      propertyState:
        (gstTreatment.country === "AU" &&
          reportState({
            propertyAddress: report.propertyAddress,
            propertyPostcode: report.propertyPostcode || inspection?.propertyPostcode || null,
          })) ||
        undefined,
      reportNumber: report.reportNumber ?? report.id,
      damageType: mapDamageType(report.hazardType),
      waterCategory: (report.waterCategory ??
        classification?.category ??
        undefined) as "1" | "2" | "3" | undefined,
      waterClass: (report.waterClass ?? classification?.class ?? undefined) as
        | "1"
        | "2"
        | "3"
        | "4"
        | undefined,
      // One line for each priced line, so that the lines add up to the total.
      // Before there is an estimate, the selected work goes without prices.
      scopeItems:
        costEstimates.length > 0
          ? estimate.lines
              .filter(({ line }) => !((line.contingency ?? 0) > 0 && line.subtotal === 0))
              .map(({ line, match }) => {
                const item = "item" in match ? match.item : undefined;
                return {
                  ...pricedInCents(line),
                  category: line.category,
                  itemType: item?.itemType,
                  gstRate: gstTreatment.ratePercent,
                  iicrcRef: item?.justification ?? undefined,
                };
              })
          : (inspection?.scopeItems ?? []).map((item) => ({
              description: item.description,
              category: item.itemType,
              itemType: item.itemType,
              quantity: item.quantity ?? 1,
              unit: item.unit ?? "each",
              unitPriceExGST: 0,
              gstRate: gstTreatment.ratePercent,
              subtotalExGST: 0,
              iicrcRef: item.justification ?? undefined,
            })),
      // RA-7736: the contingency row has no scope item (RA-7708), so it is
      // handed over separately.
      contingencyExGST,
      priced: costEstimates.length > 0,
      ...progressOf(report),
      totalExGST,
      gstAmount,
      totalIncGST,
      inspectionDate,
      reportDate: report.createdAt,
      technician:
        report.technicianName ?? inspection?.technicianName ?? undefined,
      insuranceClaim: report.claimReferenceNumber ?? undefined,
      notes: report.description ?? undefined,
    };

    const results = targetIntegrationId
      ? [
          await syncNIRToSpecificIntegration(
            session.user.id,
            targetIntegrationId,
            payload,
            undefined,
            sendAgain,
          ),
        ]
      : await syncNIRToAllConnectedIntegrations(session.user.id, payload, sendAgain);

    return NextResponse.json({
      results,
      summary: {
        total: results.length,
        success: results.filter((r) => r.status === "success").length,
        errors: results.filter((r) => r.status === "error").length,
        skipped: results.filter((r) => r.status === "skipped").length,
        incomplete: results.filter((r) => r.warning).length,
      },
    });
  } catch (error) {
    return fromException(request, error, { stage: "nir-sync" });
  }
}

/**
 * A line in whole cents. Where the rate has parts of a cent, quantity times the
 * rounded rate isn't the line's amount, and a system that works it out itself
 * would differ from the total. Such a line goes as one, at its amount.
 */
function pricedInCents(line: {
  description: string;
  quantity: number;
  unit: string;
  rate: number;
  subtotal: number;
}) {
  const unitPriceExGST = Math.round(line.rate * 100);
  const subtotalExGST = Math.round(line.subtotal * 100);
  const { description, quantity, unit } = line;
  return Math.round(quantity * unitPriceExGST) === subtotalExGST
    ? { description, quantity, unit, unitPriceExGST, subtotalExGST }
    : {
        description: `${description} (${quantity} ${unit} at $${line.rate})`,
        quantity: 1,
        unit: "lot",
        unitPriceExGST: subtotalExGST,
        subtotalExGST,
      };
}

/** How far the job is. Its own record decides. Without one, its report's, whose date may be a deadline. */
function progressOf(report: {
  status: string;
  completionDate: Date | null;
  inspection: { status: string; completedAt: Date | null } | null;
}): Pick<NIRJobPayload, "stage" | "finishedAt"> {
  const { inspection } = report;
  const status = inspection?.status ?? report.status;
  // A closed job that is opened again goes back to billing.
  if (status === "IN_BILLING") return { stage: "work" };
  if (!(WORK_OVER_INSPECTION_STATUSES as readonly string[]).includes(status)) return { stage: "estimate" };
  const at = inspection ? inspection.completedAt : report.completionDate;
  return { stage: "finished", ...(at && at <= new Date() && { finishedAt: at }) };
}

function mapDamageType(
  raw?: string | null,
): "WATER" | "FIRE" | "MOULD" | "GENERAL" {
  if (!raw) return "GENERAL";
  const u = raw.toUpperCase();
  if (u.includes("WATER") || u.includes("FLOOD") || u.includes("LEAK"))
    return "WATER";
  if (u.includes("FIRE") || u.includes("SMOKE") || u.includes("SOOT"))
    return "FIRE";
  if (u.includes("MOULD") || u.includes("MOLD") || u.includes("FUNGAL"))
    return "MOULD";
  return "GENERAL";
}
