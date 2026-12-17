import { NextRequest, NextResponse } from "next/server";
import { notifyClientStepChange } from "@/lib/pulse/notify-client-change";
import { getServerSession } from "next-auth";
import { ClaimState, InspectionStatus, type Prisma } from "@prisma/client";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { withIdempotency } from "@/lib/idempotency";
import { apiError, fromException } from "@/lib/api-errors";
import { canTransition } from "@/lib/lifecycle/inspection-state-machine";
import { writeLifecycleTransition } from "@/lib/audit/lifecycle-event";
import { onNextAction } from "@/lib/lifecycle/subscribers/next-action";
import { resolveUserGstTreatment } from "@/lib/gst/resolve-user-gst";
import Decimal from "decimal.js";
import { dollarsToCents, lineSubtotalCents } from "@/lib/invoices/calc";
import { parseFrozenEstimateLines } from "@/lib/estimate/approval-snapshot";
import { mirrorClaimProgressLifecycleState } from "@/lib/claim-progress/mirror-lifecycle-state";
import { resolveCanonicalClientForInspection } from "@/lib/canonical/resolve-job-client";
import { loadActorProgressRole } from "@/lib/progress/actor-role";
import { assertMoneyViewer } from "@/lib/auth/redact-money";
import { dueDateFor, termsSentence } from "@/lib/invoices/payment-terms";
import {
  loadDeductibleDeposit,
  loadJobTerms,
} from "@/lib/invoices/job-billing-terms";
import { depositDeductionLine } from "@/lib/invoices/deposit-invoice";
import {
  ROUNDING_LINE_CATEGORY,
  roundingLines,
} from "@/lib/invoices/rounding-line";
import {
  invoiceableJobStillHeld,
  resolveInvoiceableJob,
  type InvoiceableJob,
} from "@/lib/auth/assert-tenancy";
import {
  inspectionInvoiceQuery,
  jobInvoiceOwnerIds,
} from "@/lib/lifecycle/inspection-invoice";

const toCents = (amount: number | null) => dollarsToCents(amount ?? 0);

/**
 * RA-7705: invoice what the estimate displayed. An estimate line's approved
 * ex-GST cents are exactly the dollars the estimate screens showed the
 * customer: EstimationEngine renders `(item.subtotal || item.qty * item.rate)
 * .toFixed(2)`, and the viewers render the stored subtotal the same way.
 * The cents are read from that string in decimal, with no float multiply.
 *
 * Why not "denoise" the stored double: it carries no provenance. A float
 * product (0.69 * 22.5 = 15.524999999999999) and an explicitly supplied
 * subtotal (65.00499999999998) are both just doubles, and any rule that
 * rounds one "up to what it meant" rounds the other wrong. The displayed
 * amount is the one the customer approved, so 15.524999999999999 is $15.52
 * and 65.00499999999998 is $65.00.
 */
const approvedLineCents = (item: {
  qty: number;
  rate: number;
  subtotal: number | null;
}) =>
  new Decimal((item.subtotal || item.qty * item.rate).toFixed(2))
    .mul(100)
    .toNumber();

/**
 * RA-7705: every invoice line must satisfy
 * `lineSubtotalCents(quantity, unitPrice) === subtotal`, or an unchanged
 * re-save through the edit page and PUT reprices it. When the estimate's
 * qty x whole-cent rate already gives the approved cents, the line keeps
 * them. Otherwise (day/week pricing, a sub-cent rate such as $65.005, a
 * displayed subtotal that rounded differently from qty x rate) it is
 * invoiced as one unit at the approved cents, with the estimate's qty and
 * rate kept in the description. An adjustment line is not used: invoice
 * create/PUT and the edit page reject a negative unit price.
 */
function estimateInvoiceLine(item: {
  description: string;
  qty: number;
  unit: string | null;
  rate: number;
  subtotal: number;
}) {
  const subtotal = approvedLineCents(item);
  const unitPrice = toCents(item.rate);
  if (lineSubtotalCents(item.qty, unitPrice) === subtotal) {
    return {
      description: item.description,
      quantity: item.qty,
      unit: item.unit,
      unitPrice,
      subtotal,
    };
  }
  const unitLabel = item.unit ? ` ${item.unit}` : "";
  return {
    description: `${item.description} (${item.qty}${unitLabel} x $${item.rate})`,
    quantity: 1,
    unit: "item",
    unitPrice: subtotal,
    subtotal,
  };
}

const gstRateForTaxType = (taxType: string, tenantRate: number) =>
  taxType === "EXEMPT" || taxType === "EXEMPTOUTPUT" || taxType === "NONE"
    ? 0
    : tenantRate;

const ISSUE_INVOICE_CONTEXT = {
  invoiceStatus: null,
  invoiceHasUnreconciledPayment: false,
  reportStatus: null,
  reportDeliveredAt: null,
  handoverCompletedAt: null,
} as const;

class BillingTransitionConflict extends Error {}
class InvoiceReachLost extends Error {}

const existingInvoiceSelect = {
  id: true,
  invoiceNumber: true,
  totalIncGST: true,
  lineItems: {
    orderBy: { sortOrder: "asc" as const },
    take: 500,
    select: { id: true },
  },
} satisfies Prisma.InvoiceSelect;

function invoiceResponse(
  invoice: {
    id: string;
    invoiceNumber: string;
    totalIncGST: number;
    lineItems: { id: string }[];
  },
  reused: boolean,
) {
  return NextResponse.json(
    {
      invoiceId: invoice.id,
      invoiceNumber: invoice.invoiceNumber,
      totalIncGST: invoice.totalIncGST,
      lineItemCount: invoice.lineItems.length,
      reused,
    },
    { status: reused ? 200 : 201 },
  );
}

async function advanceInspectionToBilling(
  tx: Prisma.TransactionClient,
  args: {
    inspectionId: string;
    /** The caller, recorded as the actor. */
    userId: string;
    job: InvoiceableJob;
    actorName: string;
    actorRole: string;
  },
): Promise<"transitioned" | "already-in-billing"> {
  // Every write path of this route passes through here inside its transaction,
  // so a role or business change since the access decision rolls it all back.
  if (!(await invoiceableJobStillHeld(tx, args.job))) {
    throw new InvoiceReachLost();
  }

  const cas = await tx.inspection.updateMany({
    where: {
      id: args.inspectionId,
      userId: args.job.jobOwnerId,
      status: InspectionStatus.SUBMITTED,
      signedAt: { not: null },
    },
    data: { status: InspectionStatus.IN_BILLING },
  });

  if (cas.count === 0) {
    const current = await tx.inspection.findFirst({
      where: { id: args.inspectionId, userId: args.job.jobOwnerId },
      select: { status: true, signedAt: true },
    });
    if (current?.status === InspectionStatus.IN_BILLING && current.signedAt) {
      return "already-in-billing";
    }
    throw new BillingTransitionConflict();
  }

  await writeLifecycleTransition({
    inspectionId: args.inspectionId,
    fromState: ClaimState.CLOSEOUT,
    toState: ClaimState.INVOICE_ISSUED,
    transitionKey: "issue_invoice",
    actorUserId: args.userId,
    actorRole: args.actorRole,
    actorName: args.actorName,
    guardSnapshot: {
      previousInspectionStatus: InspectionStatus.SUBMITTED,
      newInspectionStatus: InspectionStatus.IN_BILLING,
      signed: true,
    } as Prisma.InputJsonValue,
    auditAction: "INVOICE_ISSUED",
    prismaTx: tx,
  });

  await mirrorClaimProgressLifecycleState(tx, {
    inspectionId: args.inspectionId,
    previousState: ClaimState.CLOSEOUT,
    currentState: ClaimState.INVOICE_ISSUED,
  });

  return "transitioned";
}

// GET — return existing invoice generated from this inspection (if any)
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

    // RA-8066: the caller's own job, or a job of the business they run.
    const access = await resolveInvoiceableJob(session, id);
    if (!access.ok) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Inspection not found",
        status: 404,
      });
    }
    const { jobOwnerId } = access.data;
    const invoiceOwnerIds = await jobInvoiceOwnerIds({
      userId: jobOwnerId,
      createdAt: access.data.createdAt,
    });

    const inspection = await prisma.inspection.findFirst({
      where: { id, userId: jobOwnerId },
      select: { id: true, inspectionNumber: true, reportId: true },
    });

    if (!inspection) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Inspection not found",
        status: 404,
      });
    }

    // The job's invoice: this job's report and tag, under either of its
    // invoice accounts.
    const jobInvoice = inspection.reportId
      ? [
          inspectionInvoiceQuery(
            inspection.id,
            inspection.reportId,
            invoiceOwnerIds,
          ).where,
        ]
      : [];
    // Earlier ways of finding it, kept for a job owner reading their own job.
    // A colleague on a job with no report is left with an empty OR, which
    // matches no invoice.
    const ownJobMatches = access.data.colleague
      ? []
      : [
          { userId: jobOwnerId, source: `inspection:${inspection.id}` },
          {
            userId: jobOwnerId,
            source: "inspection",
            notes: { contains: inspection.inspectionNumber },
          },
          {
            userId: jobOwnerId,
            notes: { contains: inspection.inspectionNumber },
          },
        ];

    // Prefer durable source key `inspection:{id}`; fall back to legacy notes match
    const invoice = await prisma.invoice.findFirst({
      where: { OR: [...jobInvoice, ...ownJobMatches] },
      include: {
        lineItems: {
          orderBy: { sortOrder: "asc" },
          select: {
            id: true,
            description: true,
            category: true,
            quantity: true,
            unitPrice: true,
            xeroAccountCode: true,
            subtotal: true,
            gstRate: true,
            gstAmount: true,
            total: true,
            discountAmount: true,
            sortOrder: true,
            invoiceId: true,
            estimateLineItemId: true,
            createdAt: true,
          },
        },
      },
      orderBy: { createdAt: "desc" },
    });

    if (!invoice) {
      return NextResponse.json({ invoice: null });
    }

    return NextResponse.json({ invoice });
  } catch (error) {
    return fromException(request, error, {
      stage: "inspection-generate-invoice-get",
    });
  }
}

// POST — generate an Invoice from the inspection's latest approved Estimate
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
  const { id } = await params;

  // RA-8066: the caller's own job, or a job of the business they run. Asked
  // before the idempotency replay, so a stored reply is only given to a caller
  // who can still reach the job.
  let access: Awaited<ReturnType<typeof resolveInvoiceableJob>>;
  try {
    access = await resolveInvoiceableJob(session, id);
  } catch (error) {
    return fromException(request, error, {
      stage: "inspection-generate-invoice-post",
    });
  }
  if (!access.ok) {
    return apiError(request, {
      code: "NOT_FOUND",
      message: "Inspection not found",
      status: 404,
    });
  }
  const job = access.data;

  // RA-1266: CRITICAL — generates an Invoice from an approved estimate. Retry
  // without idempotency would create two invoices for the same job.
  return withIdempotency(request, userId, async () => {
    try {
      // The job, report, client and estimate stay under the job owner's
      // account; a new invoice sits under `billingUserId`; the caller is the
      // actor.
      const { jobOwnerId, billingUserId } = job;
      const invoiceOwnerIds = await jobInvoiceOwnerIds({
        userId: jobOwnerId,
        createdAt: job.createdAt,
      });

      const gstTreatment = await resolveUserGstTreatment(userId);
      // Resolve the inspection, report and client in one tenant-scoped query.
      const inspection = await prisma.inspection.findFirst({
        where: { id, userId: jobOwnerId },
        select: {
          id: true,
          status: true,
          signedAt: true,
          reportId: true,
          inspectionNumber: true,
          propertyAddress: true,
          report: {
            select: {
              id: true,
              userId: true,
              title: true,
              propertyAddress: true,
              clientId: true,
              client: {
                select: {
                  id: true,
                  userId: true,
                  name: true,
                  email: true,
                  phone: true,
                  address: true,
                },
              },
            },
          },
        },
      });

      if (!inspection) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "Inspection not found",
          status: 404,
        });
      }

      if (
        !inspection.reportId ||
        !inspection.report ||
        inspection.report.userId !== jobOwnerId
      ) {
        return apiError(request, {
          code: "CONFLICT",
          message: "A linked report is required before generating an invoice.",
          status: 409,
        });
      }

      const report = inspection.report;
      const canonicalClient = await resolveCanonicalClientForInspection(
        prisma,
        { inspectionId: id, ownerUserId: jobOwnerId },
      );
      const client = canonicalClient ?? report.client;
      if (!client || client.userId !== jobOwnerId) {
        return apiError(request, {
          code: "CONFLICT",
          message:
            "A client linked to the job (Inspection.clientId or report) is required before generating an invoice.",
          status: 409,
        });
      }

      if (!inspection.signedAt) {
        return apiError(request, {
          code: "CONFLICT",
          message:
            "Inspection sign-off is required before generating an invoice.",
          status: 409,
        });
      }

      const currentStatus = inspection.status as InspectionStatus;
      if (currentStatus !== InspectionStatus.IN_BILLING) {
        const gate = canTransition(
          currentStatus,
          InspectionStatus.IN_BILLING,
          ISSUE_INVOICE_CONTEXT,
        );
        if (!gate.ok) {
          return NextResponse.json(
            {
              error: {
                code: "CONFLICT",
                message: `Inspection cannot enter billing from ${inspection.status}.`,
              },
              missing: gate.missing,
            },
            { status: 409 },
          );
        }
      }

      // RA-8067: the append-only transition carries the caller's current
      // database role, never the possibly stale login-cookie role.
      const actorRole = await loadActorProgressRole(userId);
      if (!actorRole) {
        return apiError(request, {
          code: "FORBIDDEN",
          message: "Forbidden",
          status: 403,
        });
      }

      const billingActor = {
        inspectionId: inspection.id,
        userId,
        job,
        actorName: session.user.name ?? "User",
        actorRole,
      };

      // The job's tagged invoice under either of its invoice accounts: asked
      // before the transaction, inside it, and after losing the estimate lock.
      const taggedInvoice = {
        userId: { in: invoiceOwnerIds },
        reportId: report.id,
        source: `inspection:${inspection.id}`,
      };

      // A durable source + report + estimate link is the business-level
      // idempotency fallback. It protects replays after the 24-hour
      // Idempotency-Key cache expires and callers that accidentally send a
      // fresh key for the same inspection.
      const existingInvoice = await prisma.invoice.findFirst({
        where: { ...taggedInvoice, estimateId: { not: null } },
        select: existingInvoiceSelect,
        orderBy: { createdAt: "desc" },
      });

      if (existingInvoice) {
        if (currentStatus !== InspectionStatus.IN_BILLING) {
          const billingResult = await prisma.$transaction((tx) =>
            advanceInspectionToBilling(tx, billingActor),
          );
          if (billingResult === "transitioned") {
            void notifyClientStepChange({
              inspectionId: inspection.id,
              fromStatus: InspectionStatus.SUBMITTED,
            });
            void onNextAction(inspection.id, InspectionStatus.IN_BILLING).catch(
              (error) =>
                console.error("[next-action] IN_BILLING nudge failed:", error),
            );
          }
        }
        return invoiceResponse(existingInvoice, true);
      }

      const estimate = await prisma.estimate.findFirst({
        where: {
          reportId: inspection.reportId,
          userId: jobOwnerId,
          status: "APPROVED",
        },
        orderBy: { version: "desc" },
        select: {
          id: true,
          version: true,
          overheads: true,
          profit: true,
          contingency: true,
          escalation: true,
          totalIncGST: true,
          termsType: true,
          depositPercent: true,
          netDays: true,
          termsNote: true,
          lineItems: {
            orderBy: { displayOrder: "asc" },
            take: 500,
            select: {
              id: true,
              code: true,
              category: true,
              description: true,
              qty: true,
              unit: true,
              rate: true,
              subtotal: true,
              isPassThrough: true,
              taxType: true,
              xeroAccountCode: true,
            },
          },
        },
      });

      if (!estimate) {
        return apiError(request, {
          code: "CONFLICT",
          message:
            "An approved estimate with line items is required before generating an invoice.",
          status: 409,
        });
      }

      const frozenVersion = await prisma.estimateVersion.findUnique({
        where: {
          estimateId_version: {
            estimateId: estimate.id,
            version: estimate.version,
          },
        },
        select: { snapshot: true },
      });
      const frozenLines = parseFrozenEstimateLines(frozenVersion?.snapshot);
      const invoiceLines =
        frozenLines ??
        estimate.lineItems.map((item) => ({
          description: item.description,
          category: item.category,
          qty: item.qty,
          unit: item.unit,
          rate: item.rate,
          subtotal: item.subtotal,
          taxType: item.taxType,
          isPassThrough: item.isPassThrough,
          xeroAccountCode: item.xeroAccountCode,
          code: item.code,
          id: item.id,
        }));

      if (invoiceLines.length === 0) {
        return apiError(request, {
          code: "CONFLICT",
          message:
            "An approved estimate with line items is required before generating an invoice.",
          status: 409,
        });
      }

      // Founder ruling 17/12/2026: the due date follows the payment terms
      // for this job: the job's override, else the client's own terms, else
      // the business default, else 30 days from the invoice date.
      const terms = await loadJobTerms({
        jobOwnerId,
        clientId: client.id,
        job: estimate,
      });
      const invoiceDate = new Date();
      const dueDate = dueDateFor(terms, invoiceDate, "final");

      // Build line items
      let subtotalExGST = 0;
      let gstAmount = 0;

      const lineItemsData: Prisma.InvoiceLineItemCreateWithoutInvoiceInput[] =
        invoiceLines.map((item, index) => {
          const { description, quantity, unit, unitPrice, subtotal } =
            estimateInvoiceLine({
              description: item.description,
              qty: item.qty,
              unit: item.unit,
              rate: item.rate,
              subtotal: item.subtotal ?? item.qty * item.rate,
            });
          const gstRate = gstRateForTaxType(
            item.taxType ?? "OUTPUT",
            gstTreatment.ratePercent,
          );
          const itemGst = Math.round(subtotal * (gstRate / 100));
          const total = subtotal + itemGst;

          subtotalExGST += subtotal;
          gstAmount += itemGst;

          return {
            description,
            category: item.category,
            quantity,
            unitPrice,
            subtotal,
            gstRate,
            gstAmount: itemGst,
            total,
            sortOrder: index,
            estimateLineItemId: "id" in item && item.id ? item.id : null,
            code: item.code ?? null,
            unit,
            isPassThrough: item.isPassThrough ?? false,
            taxType:
              gstRate === 0 ? (item.taxType ?? "OUTPUT") : gstTreatment.xeroTaxType,
            xeroAccountCode: item.xeroAccountCode ?? null,
          };
        });

      const commercialAdjustments = [
        ["Overheads", estimate.overheads],
        ["Profit", estimate.profit],
        ["Contingency", estimate.contingency],
        ["Escalation", estimate.escalation],
      ] as const;

      for (const [description, amount] of commercialAdjustments) {
        const subtotal = toCents(amount);
        if (subtotal === 0) continue;

        const itemGst = Math.round(subtotal * gstTreatment.rate);
        subtotalExGST += subtotal;
        gstAmount += itemGst;
        lineItemsData.push({
          description,
          category: "Commercial adjustment",
          quantity: 1,
          unitPrice: subtotal,
          subtotal,
          gstRate: gstTreatment.ratePercent,
          gstAmount: itemGst,
          total: subtotal + itemGst,
          sortOrder: lineItemsData.length,
          estimateLineItemId: null,
          code: null,
          unit: "item",
          isPassThrough: false,
          taxType: gstTreatment.xeroTaxType,
          xeroAccountCode: null,
        });
      }

      // RA-7650: the approved total is what the customer pays. Any gap between it
      // and the lines is its own line, so the printed figures add up.
      const difference =
        estimate.totalIncGST !== null && Number.isFinite(estimate.totalIncGST)
          ? toCents(estimate.totalIncGST) - (subtotalExGST + gstAmount)
          : 0;
      // The job is taxable if any line is: a small line's GST can round to nothing.
      const roundingRate = lineItemsData.some((l) => (l.gstRate ?? 0) > 0)
        ? gstTreatment.ratePercent
        : 0;
      for (const rounding of roundingLines(difference, roundingRate)) {
        subtotalExGST += rounding.subtotal;
        gstAmount += rounding.gstAmount;
        lineItemsData.push({
          description: "Rounding",
          category: ROUNDING_LINE_CATEGORY,
          quantity: 1,
          unitPrice: rounding.unitPrice,
          subtotal: rounding.subtotal,
          gstRate: rounding.gstRate,
          gstAmount: rounding.gstAmount,
          total: rounding.total,
          sortOrder: lineItemsData.length,
          estimateLineItemId: null,
          code: null,
          unit: "item",
          isPassThrough: false,
          taxType:
            rounding.gstRate === 0 ? "EXEMPTOUTPUT" : gstTreatment.xeroTaxType,
          xeroAccountCode: null,
        });
      }
      // A deposit already invoiced on this quote is deducted, so the client is
      // never billed twice for it. A cancelled, written-off or refunded deposit
      // is not deducted.
      const deposit = await loadDeductibleDeposit(estimate.id);
      if (deposit) {
        subtotalExGST -= deposit.subtotalExGST;
        gstAmount -= deposit.gstAmount;
        lineItemsData.push({
          ...depositDeductionLine(deposit, gstTreatment.xeroTaxType),
          sortOrder: lineItemsData.length,
          estimateLineItemId: null,
          code: null,
          xeroAccountCode: null,
        });
      }
      const totalIncGST = subtotalExGST + gstAmount;
      const notes = `Generated from approved estimate ${estimate.id} (version ${estimate.version}) for inspection ${inspection.inspectionNumber}`;

      // Use the invoice sequence to generate a number, within a transaction
      const year = new Date().getFullYear();

      const runCreate = async () =>
        prisma.$transaction(async (tx) => {
          // Re-check inside the transaction so different idempotency keys or
          // concurrent callers cannot consume a second sequence number.
          const existingInvoice = await tx.invoice.findFirst({
            where: { ...taggedInvoice, estimateId: estimate.id },
            select: existingInvoiceSelect,
            orderBy: { createdAt: "desc" },
          });
          if (existingInvoice) {
            const billingResult = await advanceInspectionToBilling(
              tx,
              billingActor,
            );
            return {
              kind: "existing" as const,
              invoice: existingInvoice,
              billingResult,
            };
          }

          // APPROVED -> LOCKED is an existing lifecycle transition. Keeping
          // this compare-and-set in the invoice transaction means a failed
          // create leaves the approved estimate available for a safe retry.
          const locked = await tx.estimate.updateMany({
            where: { id: estimate.id, userId: jobOwnerId, status: "APPROVED" },
            data: { status: "LOCKED", updatedBy: userId },
          });
          if (locked.count === 0) {
            // A concurrent transaction may have created the invoice and
            // locked the estimate while this request was waiting.
            const racedInvoice = await tx.invoice.findFirst({
              where: { ...taggedInvoice, estimateId: estimate.id },
              select: existingInvoiceSelect,
              orderBy: { createdAt: "desc" },
            });
            if (!racedInvoice) {
              return { kind: "estimate-unavailable" as const };
            }
            const billingResult = await advanceInspectionToBilling(
              tx,
              billingActor,
            );
            return {
              kind: "existing" as const,
              invoice: racedInvoice,
              billingResult,
            };
          }

          const billingResult = await advanceInspectionToBilling(
            tx,
            billingActor,
          );

          const sequence = await tx.invoiceSequence.upsert({
            where: { userId_year: { userId: billingUserId, year } },
            update: { lastNumber: { increment: 1 } },
            create: {
              userId: billingUserId,
              year,
              prefix: "RA",
              lastNumber: 1,
            },
          });
          const invoiceNumber = `${sequence.prefix}-${year}-${String(sequence.lastNumber).padStart(4, "0")}`;

          const invoice = await tx.invoice.create({
            data: {
              invoiceNumber,
              status: "DRAFT",
              userId: billingUserId,
              reportId: report.id,
              estimateId: estimate.id,
              clientId: client.id,
              customerName: client.name,
              customerEmail: client.email,
              customerPhone: client.phone,
              customerAddress: client.address ?? report.propertyAddress,
              reportTitleSnapshot: report.title,
              reportAddressSnapshot: report.propertyAddress,
              estimateRefSnapshot: `Estimate-${estimate.id.slice(0, 8)}-v${estimate.version}`,
              clientNameSnapshot: client.name,
              invoiceDate,
              dueDate,
              terms: termsSentence(terms),
              subtotalExGST,
              gstAmount,
              totalIncGST,
              amountDue: totalIncGST,
              currency: gstTreatment.currency,
              adjustmentAmount: 0,
              adjustmentNote: null,
              notes,
              source: `inspection:${inspection.id}`,
              lineItems: {
                create: lineItemsData,
              },
            },
            include: {
              // Only `lineItems.length` is read in the response (line below);
              // selecting `id` keeps the relation contract explicit.
              lineItems: {
                orderBy: { sortOrder: "asc" },
                select: { id: true },
              },
            },
          });

          await tx.invoiceAuditLog.create({
            data: {
              invoiceId: invoice.id,
              userId: userId,
              action: "created",
              description: `Invoice ${invoiceNumber} generated from inspection ${inspection.inspectionNumber}`,
            },
          });

          await tx.auditLog.create({
            data: {
              inspectionId: inspection.id,
              action: "ESTIMATE_LOCKED_FOR_INVOICE",
              entityType: "Estimate",
              entityId: estimate.id,
              userId,
              changes: JSON.stringify({
                from: "APPROVED",
                to: "LOCKED",
                invoiceId: invoice.id,
                invoiceNumber,
              }),
              previousValue: "APPROVED",
              newValue: "LOCKED",
            },
          });

          return { kind: "created" as const, invoice, billingResult };
        });

      let result;
      try {
        result = await runCreate();
      } catch (firstError: any) {
        if (firstError?.code === "P2002") {
          // Sequence conflict — sync and retry
          const prefix = "RA";
          const latestInvoice = await prisma.invoice.findFirst({
            where: {
              userId: billingUserId,
              invoiceNumber: { startsWith: `${prefix}-${year}-` },
            },
            select: { invoiceNumber: true },
            orderBy: { invoiceNumber: "desc" },
          });
          const latestNumber = latestInvoice
            ? parseInt(
                latestInvoice.invoiceNumber.replace(`${prefix}-${year}-`, ""),
                10,
              )
            : 0;
          const maxNum = Number.isNaN(latestNumber) ? 0 : latestNumber;
          await prisma.invoiceSequence.upsert({
            where: { userId_year: { userId: billingUserId, year } },
            update: { lastNumber: maxNum },
            create: {
              userId: billingUserId,
              year,
              prefix: "RA",
              lastNumber: maxNum,
            },
          });
          result = await runCreate();
        } else {
          throw firstError;
        }
      }

      if (result.kind === "estimate-unavailable") {
        return apiError(request, {
          code: "CONFLICT",
          message:
            "The approved estimate is no longer available for invoice generation.",
          status: 409,
        });
      }

      if (result.billingResult === "transitioned") {
        void notifyClientStepChange({
          inspectionId: inspection.id,
          fromStatus: InspectionStatus.SUBMITTED,
        });
        void onNextAction(inspection.id, InspectionStatus.IN_BILLING).catch(
          (error) =>
            console.error("[next-action] IN_BILLING nudge failed:", error),
        );
      }

      return invoiceResponse(result.invoice, result.kind === "existing");
    } catch (error) {
      if (error instanceof InvoiceReachLost) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "Inspection not found",
          status: 404,
        });
      }
      if (error instanceof BillingTransitionConflict) {
        return apiError(request, {
          code: "CONFLICT",
          message:
            "Inspection status changed before billing could begin. Refresh and try again.",
          status: 409,
        });
      }
      return fromException(request, error, {
        stage: "inspection-generate-invoice-post",
      });
    }
  });
}
