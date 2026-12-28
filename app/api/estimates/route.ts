import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { sanitizeString } from "@/lib/sanitize";
import { applyRateLimit } from "@/lib/rate-limiter";
import { withIdempotency } from "@/lib/idempotency";
import { apiError, fromException } from "@/lib/api-errors";
import { assertMoneyViewer } from "@/lib/auth/redact-money";
import {
  invoiceableJobStillHeld,
  resolvePriceableReport,
  resolveOwnReach,
} from "@/lib/auth/assert-tenancy";
import { recordMutationAudit } from "@/lib/audit-log";
import { quoteContent, retireClientAnswer } from "@/lib/estimate/client-approval";
import { lockReportForPricing } from "@/lib/estimate/report-pricing-lock";
import { readPricingFreeze } from "@/lib/estimate/pricing-freeze";
import { computeEstimateTotals } from "@/lib/estimate/totals";
import { resolveUserGstTreatment } from "@/lib/gst/resolve-user-gst";

const MAX_ESTIMATE_LINE_ITEMS = 500;

function parseStored(json: string | null | undefined) {
  if (!json) return null;
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

/**
 * The one owner of "what amount gets saved" (RA-7650). Every line quantity, rate
 * and amount, and every total, that POST writes comes out of here; nothing else
 * may build them. Returns null when any of them cannot be held as money.
 *
 * A line with no rate keeps its stored amount, or nothing. The one thing the
 * request's amount can say is a literal 0, "now zero"; the rest is ignored.
 */
function priceLinesForSave(
  requestLines: any[],
  storedAmounts: Map<string, number>,
  rates: any,
  params: any,
  gstRatePercent: number,
) {
  const priced = computeEstimateTotals(
    requestLines.map((item) => ({
      ...item,
      subtotal: item.subtotal === 0 ? 0 : (storedAmounts.get(item.id) ?? 0),
    })),
    rates,
    params,
    gstRatePercent,
  );
  // Line by line as well as in total: two huge lines that cancel leave the
  // totals looking ordinary. Cents must still be held exactly.
  const written = [
    ...priced.lineItems.flatMap((li) => [li.qty, li.rate, li.subtotal]),
    ...Object.values(priced.totals),
  ];
  const holdable = written.every(
    (value) =>
      typeof value === "number" &&
      Number.isSafeInteger(Math.round(value * 100)),
  );
  return holdable ? priced : null;
}

// What each column the request supplies may hold. Anything else is refused here
// rather than thrown by the calculation or the database.
const isText = (value: unknown) => typeof value === "string";
const optional = (value: unknown, is: (value: unknown) => boolean) =>
  value === undefined || value === null || is(value);
const isOrder = (value: unknown) =>
  Number.isInteger(value) && Math.abs(value as number) < 2 ** 31;

/** Quantity, rate and amount are checked by priceLinesForSave. */
function isSavableLine(item: any): boolean {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  return (
    [item.category, item.description, item.unit].every(isText) &&
    [
      item.code,
      item.formula,
      item.changeReason,
      item.sourceCostItemId,
      item.equipmentData?.type,
    ].every((value) => optional(value, isText)) &&
    optional(item.isScopeLinked, (value) => typeof value === "boolean") &&
    optional(item.displayOrder, isOrder)
  );
}

export async function POST(request: NextRequest) {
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
  const userId = session.user.id;

  const rateLimited = await applyRateLimit(request, {
    maxRequests: 20,
    prefix: "estimates",
    key: userId,
  });
  if (rateLimited) return rateLimited;

  // RA-8809: whose report this is, asked BEFORE the idempotency layer, which
  // would otherwise replay a stored answer to a caller who has since lost reach.
  const peek = await request
    .clone()
    .json()
    .catch(() => null);
  if (peek === null) {
    return apiError(request, {
      code: "VALIDATION",
      message: "Invalid JSON body",
      status: 400,
    });
  }
  if (typeof peek.reportId !== "string" || !peek.reportId) {
    return apiError(request, {
      code: "VALIDATION",
      message: "Missing required field: reportId",
      status: 400,
    });
  }
  const reportId: string = peek.reportId;
  const priceable = await resolvePriceableReport(session, reportId);
  if (!priceable.ok) {
    return apiError(request, {
      code: "NOT_FOUND",
      message: priceable.reason,
      status: priceable.status,
    });
  }
  const { reportOwnerId } = priceable.data;

  // RA-1266: Idempotency-Key prevents duplicate estimates on client retry.
  // Rate limit stays outside so repeated keys still count toward the quota.
  return withIdempotency(request, userId, async (rawBody) => {
    try {
      let body: any;
      try {
        body = rawBody ? JSON.parse(rawBody) : {};
      } catch {
        return apiError(request, {
          code: "VALIDATION",
          message: "Invalid JSON body",
          status: 400,
        });
      }
      const {
        scopeId,
        rateTables,
        commercialParams,
        lineItems,
        assumptions,
        inclusions,
        exclusions,
        allowances,
        complianceStatement,
        disclaimer,
        status,
        version,
      } = body;

      // Verify prisma.estimate exists
      if (!prisma || typeof prisma.estimate === "undefined") {
        return apiError(request, {
          code: "INTERNAL",
          message: "Database models not initialized. Please contact support.",
          status: 500,
          stage: "prisma-init-check",
        });
      }

      if (lineItems !== undefined && !Array.isArray(lineItems)) {
        return apiError(request, {
          code: "VALIDATION",
          message: "lineItems must be an array",
          status: 400,
        });
      }
      const incomingLineItems: any[] = Array.isArray(lineItems)
        ? lineItems
        : [];
      if (incomingLineItems.length > MAX_ESTIMATE_LINE_ITEMS) {
        return apiError(request, {
          code: "VALIDATION",
          message: `lineItems cannot exceed ${MAX_ESTIMATE_LINE_ITEMS} items`,
          status: 400,
        });
      }

      // An empty value means "not given" for these three, as it is saved below.
      if (
        (scopeId && !isText(scopeId)) ||
        (version && !isOrder(version)) ||
        (body.estimatedDuration && !Number.isFinite(body.estimatedDuration))
      ) {
        return apiError(request, {
          code: "VALIDATION",
          message: "An estimate field is not in the expected format",
          status: 400,
        });
      }

      // RA-7650: the tax rate belongs to the business, not to the request.
      const { ratePercent: gstRatePercent } =
        await resolveUserGstTreatment(reportOwnerId);

      const estimateFields = {
        reportId,
        scopeId: scopeId || null,
        assumptions: assumptions ? sanitizeString(assumptions, 5000) : null,
        inclusions: inclusions ? sanitizeString(inclusions, 5000) : null,
        exclusions: exclusions ? sanitizeString(exclusions, 5000) : null,
        allowances: allowances ? sanitizeString(allowances, 5000) : null,
        complianceStatement: complianceStatement
          ? sanitizeString(complianceStatement, 5000)
          : null,
        disclaimer: disclaimer ? sanitizeString(disclaimer, 5000) : null,
        // Left as saved when the page doesn't send it, so a save that changes
        // nothing changes nothing.
        estimatedDuration:
          "estimatedDuration" in body ? body.estimatedDuration || null : undefined,
        updatedBy: userId,
      };

      // RA-8809: one save at a time per report, and nothing is decided from a
      // row read before the lock.
      const outcome = await prisma.$transaction(
        async (tx) => {
          await lockReportForPricing(tx, reportId);
          if (!(await invoiceableJobStillHeld(tx, priceable.data))) {
            return {
              refused: {
                code: "NOT_FOUND",
                message: "Report not found",
                status: 404,
              },
            } as const;
          }

          // RA-6970: a caller-supplied scopeId must be this report's scope. A
          // foreign one would squat that Scope's @unique estimate slot.
          if (scopeId) {
            const scope = await tx.scope.findFirst({
              where: { id: scopeId, reportId },
              select: { id: true },
            });
            if (!scope) {
              return {
                refused: {
                  code: "NOT_FOUND",
                  message: "Scope not found",
                  status: 404,
                },
              } as const;
            }
          }

          // RA-6961: `userId` constrains BOTH branches of the OR, so no other
          // account's estimate can be resolved and overwritten.
          const existingEstimate = await tx.estimate.findFirst({
            where: {
              userId: reportOwnerId,
              OR: [{ reportId }, ...(scopeId ? [{ scopeId }] : [])],
            },
            orderBy: { createdAt: "desc" },
            select: {
              id: true,
              status: true,
              version: true,
              scopeId: true,
              rateTables: true,
              commercialParams: true,
              totalIncGST: true,
              assumptions: true,
              inclusions: true,
              exclusions: true,
              allowances: true,
              complianceStatement: true,
              disclaimer: true,
              estimatedDuration: true,
            },
          });

          if ((await readPricingFreeze(tx, reportId)).estimateFrozen) {
            return {
              refused: {
                code: "CONFLICT",
                message:
                  "Approved and locked estimates are immutable. Use the variation workflow for changes.",
                status: 409,
              },
            } as const;
          }

          const currentStatus = existingEstimate?.status ?? "DRAFT";
          if (status !== undefined && status !== currentStatus) {
            return {
              refused: {
                code: "CONFLICT",
                message:
                  "Estimate status cannot be changed through the save endpoint. Use the status workflow.",
                status: 409,
              },
            } as const;
          }

          // After the freeze and status answers, which hold whatever is sent.
          if (!incomingLineItems.every(isSavableLine)) {
            return {
              refused: {
                code: "VALIDATION",
                message:
                  "Each line item needs a category, description and unit, in the expected format",
                status: 400,
              },
            } as const;
          }

          const existingLineItems = existingEstimate
            ? await tx.estimateLineItem.findMany({
                where: { estimateId: existingEstimate.id },
                select: {
                  id: true,
                  category: true,
                  description: true,
                  qty: true,
                  unit: true,
                  rate: true,
                  subtotal: true,
                },
                orderBy: { displayOrder: "asc" },
                take: MAX_ESTIMATE_LINE_ITEMS + 1,
              })
            : [];
          if (existingLineItems.length > MAX_ESTIMATE_LINE_ITEMS) {
            return {
              refused: {
                code: "VALIDATION",
                message: `Estimate cannot exceed ${MAX_ESTIMATE_LINE_ITEMS} line items`,
                status: 409,
              },
            } as const;
          }
          const storedAmounts = new Map(
            existingLineItems.map((li) => [li.id, li.subtotal]),
          );
          const storedIds = new Set(storedAmounts.keys());
          const sentStoredIds = incomingLineItems
            .map((item) => item.id)
            .filter((id) => storedIds.has(id));
          if (new Set(sentStoredIds).size !== sentStoredIds.length) {
            return {
              refused: {
                code: "VALIDATION",
                message: "The same line was sent more than once",
                status: 400,
              },
            } as const;
          }

          // RA-7650: totals are worked out here from the lines; the totals in
          // the request are ignored. A body without rate tables or markups
          // keeps the stored ones.
          const rates = rateTables ?? parseStored(existingEstimate?.rateTables);
          const params =
            commercialParams ?? parseStored(existingEstimate?.commercialParams);
          const priced = priceLinesForSave(
            incomingLineItems,
            storedAmounts,
            rates,
            params,
            gstRatePercent,
          );
          if (!priced) {
            return {
              refused: {
                code: "VALIDATION",
                message:
                  "A quantity, rate or amount on this estimate is missing or too large",
                status: 400,
              },
            } as const;
          }
          const { lineItems: pricedLineItems, totals } = priced;

          const estimateData = {
            ...estimateFields,
            ...totals,
            rateTables: rates ? JSON.stringify(rates) : null,
            commercialParams: params
              ? JSON.stringify({ ...params, gstPercent: gstRatePercent })
              : null,
            status: currentStatus,
            version: existingEstimate
              ? existingEstimate.version + 1
              : version || 1,
          };
          const newLineItem = (item: any) => ({
            code: item.code || null,
            category: item.category,
            description: item.description,
            qty: item.qty,
            unit: item.unit,
            rate: item.rate,
            formula: item.formula || null,
            subtotal: item.subtotal,
            isScopeLinked: item.isScopeLinked || false,
            isEstimatorAdded: item.isEstimatorAdded !== false,
            displayOrder: item.displayOrder || 0,
            createdBy: userId,
            changeReason: item.changeReason || null,
            sourceCostItemId: item.sourceCostItemId || null,
          });

          if (!existingEstimate) {
            return {
              created: true,
              // An answer from before this estimate existed was to another price.
              retired: await retireClientAnswer(tx, reportId, "COST_ESTIMATE", userId),
              saved: await tx.estimate.create({
                data: {
                  ...estimateData,
                  createdBy: userId,
                  userId: reportOwnerId,
                  lineItems: {
                    create: pricedLineItems.map((item) => ({
                      ...newLineItem(item),
                      modifiedBy: userId,
                    })),
                  },
                },
                include: { lineItems: true },
              }),
            } as const;
          }

          // RA-1359 — diff-and-sync instead of deleteMany+create, which wiped
          // createdBy / modifiedBy / modifiedAt / changeReason on every save,
          // destroying the line-item audit trail the billing-dispute evidence
          // story depends on. A matching id is updated, an unknown or missing
          // id is created, and a row the caller dropped is deleted.
          const keptIds = new Set(
            incomingLineItems.map((item) => item.id).filter(Boolean),
          );
          const toDeleteIds = [...storedIds].filter((id) => !keptIds.has(id));
          if (toDeleteIds.length > 0) {
            await tx.estimateLineItem.deleteMany({
              where: { id: { in: toDeleteIds } },
            });
          }

          for (const item of pricedLineItems) {
            if (!storedIds.has(item.id)) continue;
            const { createdBy: _creator, ...changes } = newLineItem(item);
            await tx.estimateLineItem.update({
              where: { id: item.id },
              // RA-1359: preserve createdBy; track the edit on modifiedBy +
              // modifiedAt + changeReason.
              data: { ...changes, modifiedBy: userId, modifiedAt: new Date() },
            });
          }

          const saved = await tx.estimate.update({
            where: { id: existingEstimate.id },
            data: {
              ...estimateData,
              lineItems: {
                create: pricedLineItems
                  .filter((item) => !storedIds.has(item.id))
                  .map(newLineItem),
              },
            },
            include: { lineItems: true },
          });
          // RA-8455: the client answers one exact quote, so changing it means
          // asking again.
          const retired =
            quoteContent({ ...existingEstimate, lineItems: existingLineItems }) ===
            quoteContent(saved)
              ? null
              : await retireClientAnswer(tx, reportId, "COST_ESTIMATE", userId);
          return { created: false, saved, retired } as const;
        },
        { timeout: 15_000 },
      );

      if (outcome.refused) {
        return apiError(request, outcome.refused);
      }
      const estimate = outcome.saved;

      await recordMutationAudit({
        resource: "estimate",
        resourceId: estimate.id,
        verb: outcome.created ? "CREATE" : "UPDATE",
        action: "estimate.save",
        actorUserId: userId,
        metadata: {
          reportId,
          reportOwnerId,
          version: estimate.version,
          totalIncGST: estimate.totalIncGST,
        },
        request,
      });

      return NextResponse.json({
        id: estimate.id,
        reportId: estimate.reportId,
        scopeId: estimate.scopeId,
        status: estimate.status,
        version: estimate.version,
        // The client has to be asked again about the changed quote.
        clientAnswerRetired: outcome.retired !== null,
        rateTables: estimate.rateTables
          ? JSON.parse(estimate.rateTables)
          : null,
        commercialParams: estimate.commercialParams
          ? JSON.parse(estimate.commercialParams)
          : null,
        lineItems: estimate.lineItems,
        totals: {
          labourSubtotal: estimate.labourSubtotal,
          equipmentSubtotal: estimate.equipmentSubtotal,
          chemicalsSubtotal: estimate.chemicalsSubtotal,
          subcontractorSubtotal: estimate.subcontractorSubtotal,
          travelSubtotal: estimate.travelSubtotal,
          wasteSubtotal: estimate.wasteSubtotal,
          overheads: estimate.overheads,
          profit: estimate.profit,
          contingency: estimate.contingency,
          escalation: estimate.escalation,
          subtotalExGST: estimate.subtotalExGST,
          gst: estimate.gst,
          totalIncGST: estimate.totalIncGST,
        },
        assumptions: estimate.assumptions,
        inclusions: estimate.inclusions,
        exclusions: estimate.exclusions,
        allowances: estimate.allowances,
        complianceStatement: estimate.complianceStatement,
        disclaimer: estimate.disclaimer,
        estimatedDuration: estimate.estimatedDuration,
      });
    } catch (error) {
      // fromException maps P2002 → 409 CONFLICT and P2003 → 409 CONFLICT
      // automatically (see lib/api-errors.ts).
      return fromException(request, error, { stage: "save" });
    }
  });
}

export async function GET(request: NextRequest) {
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

    const { searchParams } = new URL(request.url);
    const reportId = searchParams.get("reportId");

    if (reportId) {
      // Verify prisma.estimate exists
      if (!prisma || typeof prisma.estimate === "undefined") {
        return apiError(request, {
          code: "INTERNAL",
          message: "Database models not initialized",
          status: 500,
          stage: "prisma-init-check",
        });
      }

      // Get estimate for specific report. RA-8809: the one saved under the
      // report's owner, for a caller who may price that report.
      const priceable = await resolvePriceableReport(session, reportId);
      if (!priceable.ok) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "Estimate not found",
          status: priceable.status,
        });
      }
      const estimate = await prisma.estimate.findFirst({
        where: {
          reportId,
          userId: priceable.data.reportOwnerId,
        },
        include: {
          lineItems: {
            orderBy: { displayOrder: "asc" },
          },
          versions: {
            orderBy: { version: "desc" },
          },
          variations: {
            orderBy: { variationNumber: "desc" },
          },
        },
        orderBy: { createdAt: "desc" },
      });

      if (!estimate) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "Estimate not found",
          status: 404,
        });
      }

      return NextResponse.json({
        id: estimate.id,
        reportId: estimate.reportId,
        scopeId: estimate.scopeId,
        status: estimate.status,
        version: estimate.version,
        rateTables: estimate.rateTables
          ? JSON.parse(estimate.rateTables)
          : null,
        commercialParams: estimate.commercialParams
          ? JSON.parse(estimate.commercialParams)
          : null,
        lineItems: estimate.lineItems,
        totals: {
          labourSubtotal: estimate.labourSubtotal,
          equipmentSubtotal: estimate.equipmentSubtotal,
          chemicalsSubtotal: estimate.chemicalsSubtotal,
          subcontractorSubtotal: estimate.subcontractorSubtotal,
          travelSubtotal: estimate.travelSubtotal,
          wasteSubtotal: estimate.wasteSubtotal,
          overheads: estimate.overheads,
          profit: estimate.profit,
          contingency: estimate.contingency,
          escalation: estimate.escalation,
          subtotalExGST: estimate.subtotalExGST,
          gst: estimate.gst,
          totalIncGST: estimate.totalIncGST,
        },
        assumptions: estimate.assumptions,
        inclusions: estimate.inclusions,
        exclusions: estimate.exclusions,
        allowances: estimate.allowances,
        complianceStatement: estimate.complianceStatement,
        disclaimer: estimate.disclaimer,
        versions: estimate.versions,
        variations: estimate.variations,
      });
    }

    // Get all estimates for user, less any on reports no longer theirs to see
    // the money of (a business they have left).
    // RA-8809: the caller's own records, less any a business they left holds.
    const reach = await resolveOwnReach(session);
    if (!reach.ok) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: reach.reason,
        status: reach.status,
      });
    }
    // RA-1376: bounded list query (CLAUDE.md rule 4).
    const estimates = await prisma.estimate.findMany({
      where: { userId: session.user.id, report: reach.data },
      include: {
        report: {
          select: {
            id: true,
            title: true,
            clientName: true,
            propertyAddress: true,
          },
        },
        lineItems: {
          orderBy: { displayOrder: "asc" },
        },
      },
      orderBy: { createdAt: "desc" },
      take: 50,
    });

    return NextResponse.json(
      estimates.map((estimate: (typeof estimates)[number]) => ({
        id: estimate.id,
        reportId: estimate.reportId,
        scopeId: estimate.scopeId,
        status: estimate.status,
        version: estimate.version,
        rateTables: estimate.rateTables
          ? JSON.parse(estimate.rateTables)
          : null,
        commercialParams: estimate.commercialParams
          ? JSON.parse(estimate.commercialParams)
          : null,
        totals: {
          totalIncGST: estimate.totalIncGST,
        },
        report: estimate.report,
        lineItems: estimate.lineItems,
      })),
    );
  } catch (error) {
    return fromException(request, error, { stage: "list" });
  }
}
