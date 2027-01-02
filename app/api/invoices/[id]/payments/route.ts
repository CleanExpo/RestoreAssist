import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { closeStaleCheckouts } from "@/lib/invoices/checkout-session";
import { prisma } from "@/lib/prisma";
import { balanceAddsUp } from "@/lib/invoices/chargeable";
import { withAppliedCredit } from "@/lib/invoices/credit-evidence";
import { ownRecords } from "@/lib/auth/own-records";
import { PaymentMethod } from "@prisma/client";
import { isOutstanding } from "@/lib/invoice-status";
import { billingToday } from "@/lib/invoices/billing-day";
import { InvoiceInputError, readDay } from "@/lib/invoices/read-invoice";
import {
  MAX_BODY_CACHE_BYTES,
  completeIdempotentSuccessInTransaction,
  getIdempotencyKey,
  withIdempotency,
} from "@/lib/idempotency";
import { apiError, fromException } from "@/lib/api-errors";
import { requireAddon } from "@/lib/entitlements";
import { PAYMENTS_SKU } from "@/lib/billing/payments-addon";
import { resourceBillsToCaller } from "@/lib/organization-credits";
import { assertMoneyViewer } from "@/lib/auth/redact-money";

const MAX_SERIALIZABLE_ATTEMPTS = 3;

function paymentConflict(): Error & { code: "P2034" } {
  return Object.assign(new Error("Invoice payment state changed"), {
    code: "P2034" as const,
  });
}

/** The answer describes this moment only: look again when the key is retried. */
function retryable(response: NextResponse): NextResponse {
  response.headers.set("X-RestoreAssist-Idempotency-No-Cache", "true");
  return response;
}

/** The page does not say what it was looking at, so its payment may be old. */
function outOfDate(request: NextRequest): NextResponse {
  return apiError(request, {
    code: "CONFLICT",
    message:
      "This page is out of date, so nothing was recorded. Reload it, check the payments, then try again if yours is not there.",
    status: 409,
  });
}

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

  // RA-6920 B4: manual/bank-deposit payment recording is gated by the
  // recurring $11/mo PAYMENTS add-on. requireAddon returns a fail-closed 402
  // (code ADDON_REQUIRED) when the workspace has no ACTIVE FeatureEntitlement.
  // Existing workspaces that already recorded a manual payment before this
  // gate shipped are grandfathered by scripts/grandfather-payments-addon.ts
  // (run in the same deploy window as this PR) so they are not locked out.
  const addonGate = await requireAddon(userId, PAYMENTS_SKU);
  if (!addonGate.allowed) return addonGate.response;

  const { id } = await params;

  // RA-7893: the PAYMENTS gate above reads the caller's CURRENT business, so
  // the invoice must belong to that business (resourceBillsToCaller): never one
  // its creator made before joining it. Asked before a kept answer is given
  // back, which holds the invoice and its payments.
  let owned: { userId: string; createdAt: Date } | null;
  let billsHere = false;
  try {
    owned = await prisma.invoice.findUnique({
      where: { id, ...(await ownRecords(userId)) },
      select: { userId: true, createdAt: true },
    });
    billsHere = owned !== null && (await resourceBillsToCaller(userId, owned));
  } catch (error: unknown) {
    return fromException(request, error, { stage: "payment-lookup" });
  }
  if (!owned) {
    return apiError(request, {
      code: "NOT_FOUND",
      message: "Invoice not found",
      status: 404,
    });
  }
  if (!billsHere) {
    return apiError(request, {
      code: "PAYMENT_REQUIRED",
      message: `The "${PAYMENTS_SKU}" add-on is required for this feature`,
      status: 402,
    });
  }
  // A page from before this rule could record the same money twice.
  if (request.headers.get("Idempotency-Key") === null) return outOfDate(request);

  // RA-1266: the Idempotency-Key keeps a retried POST from recording the
  // payment twice.
  const response = await withIdempotency(request, userId, async (rawBody) => {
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
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return apiError(request, {
          code: "VALIDATION",
          message: "Invalid JSON body",
          status: 400,
        });
      }
      const {
        amount,
        paymentMethod,
        reference,
        notes,
        paymentDate,
        expectedAmountDue,
        currency,
      } = body;

      if (!Number.isInteger(expectedAmountDue)) return retryable(outOfDate(request));

      if (!Number.isInteger(amount) || amount <= 0) {
        return apiError(request, {
          code: "VALIDATION",
          message: "Valid payment amount is required",
          status: 400,
        });
      }

      if (!paymentMethod) {
        return apiError(request, {
          code: "VALIDATION",
          message: "Payment method is required",
          status: 400,
        });
      }
      // An unknown method reached prisma.invoicePayment.create and answered 500
      // ("EFT" in the V1 reference claim). It is the caller's input: say so.
      if (!(Object.values(PaymentMethod) as string[]).includes(paymentMethod)) {
        return apiError(request, {
          code: "VALIDATION",
          message: `Unknown payment method. Use one of: ${Object.values(PaymentMethod).join(", ")}`,
          status: 400,
        });
      }

      for (const [field, value] of Object.entries({ reference, notes })) {
        if (value != null && typeof value !== "string") {
          return apiError(request, {
            code: "VALIDATION",
            message: `${field} must be text`,
            status: 400,
          });
        }
      }
      let paidOn: Date | undefined;
      try {
        paidOn = readDay(paymentDate, "paymentDate");
        if (paidOn && paidOn > (await billingToday(owned.userId))) {
          throw new InvoiceInputError("The payment date has not come yet", {
            paymentDate: "Must be today or earlier",
          });
        }
      } catch (error) {
        if (!(error instanceof InvoiceInputError)) throw error;
        return apiError(request, {
          code: "VALIDATION",
          message: error.message,
          status: 400,
          fields: error.fields,
        });
      }

      // The wrapper has already checked this header.
      const keyResult = getIdempotencyKey(request);
      const key = keyResult.ok ? keyResult.key : null;

      // Asked before the transaction, which has a connection of its own.
      const mine = await ownRecords(userId);
      let result:
        | { kind: "recorded"; recorded: object }
        | { kind: "not-found" }
        | { kind: "invalid-status" }
        | { kind: "invalid-balance" }
        | { kind: "over-allocation" }
        | { kind: "other-currency"; currency: string }
        | { kind: "stale-balance" }
        | undefined;

      for (let attempt = 1; attempt <= MAX_SERIALIZABLE_ATTEMPTS; attempt++) {
        try {
          result = await prisma.$transaction(
            async (tx) => {
              const invoice = await tx.invoice.findUnique({
                where: { id, ...mine },
                select: {
                  id: true,
                  userId: true,
                  status: true,
                  currency: true,
                  totalIncGST: true,
                  amountPaid: true,
                  amountDue: true,
                  paidDate: true,
                },
              });

              if (!invoice) return { kind: "not-found" as const };
              // The amount is in the invoice's own currency, or not taken.
              if (currency != null && currency !== invoice.currency) {
                return { kind: "other-currency" as const, currency: invoice.currency };
              }
              if (!isOutstanding(invoice.status)) {
                return { kind: "invalid-status" as const };
              }
              if (
                invoice.amountPaid < 0 ||
                invoice.amountDue < 0 ||
                !balanceAddsUp(await withAppliedCredit(tx, invoice))
              ) {
                return { kind: "invalid-balance" as const };
              }
              // The caller worked from another balance, so there is a payment
              // or credit it has not seen. It may be this very one.
              if (expectedAmountDue !== invoice.amountDue) {
                return { kind: "stale-balance" as const };
              }
              if (amount > invoice.amountDue) {
                return { kind: "over-allocation" as const };
              }

              const newAmountPaid = invoice.amountPaid + amount;
              const newAmountDue = invoice.amountDue - amount;
              const newStatus = newAmountDue === 0 ? "PAID" : "PARTIALLY_PAID";
              const paymentDate = paidOn ?? new Date();
              // Paid in full on the day the last of the money came, which isn't
              // always the day it was written down.
              let paidAt = invoice.paidDate;
              if (newAmountDue === 0) {
                const { _max } = await tx.invoicePayment.aggregate({
                  where: { invoiceId: id },
                  _max: { paymentDate: true },
                });
                const last = _max.paymentDate;
                paidAt = last && last > paymentDate ? last : paymentDate;
              }

              // Compare-and-set the exact financial snapshot read above. A
              // concurrent payment changes either amount field, making this
              // write lose and forcing a serializable retry with fresh values.
              const updated = await tx.invoice.updateMany({
                where: {
                  id,
                  ...mine,
                  amountPaid: invoice.amountPaid,
                  amountDue: invoice.amountDue,
                },
                data: {
                  amountPaid: newAmountPaid,
                  amountDue: newAmountDue,
                  status: newStatus,
                  paidDate: paidAt,
                },
              });
              if (updated.count === 0) throw paymentConflict();

              const payment = await tx.invoicePayment.create({
                data: {
                  amount,
                  currency: invoice.currency,
                  paymentMethod,
                  reference,
                  notes,
                  paymentDate,
                  invoiceId: id,
                  userId,
                  reconciled: false,
                },
              });

              await tx.invoicePaymentAllocation.create({
                data: {
                  paymentId: payment.id,
                  invoiceId: id,
                  allocatedAmount: amount,
                },
              });

              await tx.invoiceAuditLog.create({
                data: {
                  invoiceId: id,
                  userId,
                  action: "payment_received",
                  description: `Payment of $${(amount / 100).toFixed(2)} received via ${paymentMethod}`,
                  metadata: {
                    paymentId: payment.id,
                    amount,
                    currency: invoice.currency,
                    paymentMethod,
                    reference,
                    // For a page that never saw the answer, however late it asks.
                    ...(key ? { attempt: key } : {}),
                  },
                },
              });

              const updatedInvoice = await tx.invoice.findUnique({
                where: { id, ...mine },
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
                  payments: {
                    orderBy: { paymentDate: "desc" },
                    select: {
                      id: true,
                      amount: true,
                      currency: true,
                      paymentMethod: true,
                      paymentDate: true,
                      reference: true,
                      notes: true,
                      stripePaymentIntentId: true,
                      stripeChargeId: true,
                      externalPaymentId: true,
                      externalProvider: true,
                      webhookEventId: true,
                      reconciled: true,
                      reconciledAt: true,
                      reconciledBy: true,
                      invoiceId: true,
                      userId: true,
                      createdAt: true,
                      updatedAt: true,
                    },
                  },
                },
              });

              const recorded = {
                payment,
                invoice: updatedInvoice,
                message: "Payment recorded successfully",
              };
              // Saved with the payment, so a retry after a lost answer gets
              // this one back instead of recording the money again.
              // One too long to keep is kept as the figures alone.
              let kept = JSON.stringify(recorded);
              if (kept.length > MAX_BODY_CACHE_BYTES) {
                kept = JSON.stringify({
                  payment: {
                    id: payment.id,
                    amount: payment.amount,
                    currency: payment.currency,
                    paymentMethod: payment.paymentMethod,
                    paymentDate: payment.paymentDate,
                    invoiceId: payment.invoiceId,
                  },
                  invoice: {
                    id,
                    amountPaid: newAmountPaid,
                    amountDue: newAmountDue,
                    status: newStatus,
                  },
                  message: recorded.message,
                });
              }
              if (
                key &&
                !(await completeIdempotentSuccessInTransaction({
                  tx,
                  scope: userId,
                  key,
                  method: "POST",
                  path: request.nextUrl.pathname,
                  rawBody,
                  responseBody: kept,
                  responseStatus: 201,
                }))
              ) {
                throw paymentConflict();
              }

              return { kind: "recorded" as const, recorded };
            },
            { isolationLevel: "Serializable" },
          );
          break;
        } catch (error) {
          const code = (error as { code?: string })?.code;
          if (code === "P2034") {
            if (attempt < MAX_SERIALIZABLE_ATTEMPTS) continue;
            break;
          }
          throw error;
        }
      }

      if (!result) {
        return retryable(apiError(request, {
          code: "CONFLICT",
          message: "Invoice payment state changed; retry the payment",
          status: 409,
        }));
      }
      if (result.kind === "not-found") {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "Invoice not found",
          status: 404,
        });
      }
      if (result.kind === "other-currency") {
        return apiError(request, {
          code: "VALIDATION",
          message: `This invoice is in ${result.currency}`,
          status: 400,
        });
      }
      if (result.kind === "invalid-status") {
        return apiError(request, {
          code: "VALIDATION",
          message:
            "A payment can only be recorded on an invoice that has been sent and is not yet settled",
          status: 400,
        });
      }
      if (result.kind === "invalid-balance") {
        return retryable(apiError(request, {
          code: "CONFLICT",
          message:
            "Invoice balance is inconsistent; reconcile it before recording payment",
          status: 409,
        }));
      }
      if (result.kind === "stale-balance") {
        await closeStaleCheckouts(id);
        return apiError(request, {
          code: "VALIDATION",
          message:
            "The balance has changed since you opened this invoice, so nothing was recorded. Check the payments, then try again if yours is not there.",
          status: 400,
        });
      }
      if (result.kind === "over-allocation") {
        // This can be the retry of a payment that was saved just before the
        // server stopped, with the page for the old balance still open.
        await closeStaleCheckouts(id);
        return apiError(request, {
          code: "VALIDATION",
          message: "Payment amount exceeds amount due",
          status: 400,
        });
      }

      return NextResponse.json(result.recorded, {
        status: 201,
        headers: {
          ...(key
            ? { "X-RestoreAssist-Idempotency-Completed-In-Transaction": "true" }
            : {}),
        },
      });
    } catch (error: any) {
      console.error("Error recording payment:", error);
      return fromException(request, error, { stage: "record-payment" });
    }
  }, { successCompletedInHandler: "when-marked" });

  // The balance has changed, so a payment page for the old one must go. A
  // replayed answer comes here too: the first try may have stopped before this.
  if (response.ok) await closeStaleCheckouts(id);
  return response;
}

/**
 * Whether a payment sent earlier under a key was recorded, for a page that
 * never saw the answer. It changes nothing.
 */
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
    const userId = session.user.id;
    const { id } = await params;
    const key = request.nextUrl.searchParams.get("attempt");
    if (!key) {
      return apiError(request, {
        code: "VALIDATION",
        message: "attempt is required",
        status: 400,
      });
    }
    const owned = await prisma.invoice.findUnique({
      where: { id, ...(await ownRecords(userId)) },
      select: { id: true },
    });
    if (!owned) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Invoice not found",
        status: 404,
      });
    }
    // One still being worked on has no answer yet. Asked first: a payment saved
    // between the two questions is then found by the second.
    const running = await prisma.idempotencyRecord.findFirst({
      where: { scope: userId, key, status: "PENDING", expiresAt: { gt: new Date() } },
      select: { id: true },
    });
    // Kept with the payment itself, so the answer never runs out, and only a
    // payment on this very invoice counts.
    const recorded = await prisma.invoiceAuditLog.findFirst({
      where: {
        invoiceId: id,
        action: "payment_received",
        metadata: { path: ["attempt"], equals: key },
      },
      select: { id: true },
    });
    const outcome = recorded ? "recorded" : running ? "pending" : "not-recorded";
    return NextResponse.json({ outcome });
  } catch (error) {
    return fromException(request, error, { stage: "payment-attempt" });
  }
}
