/**
 * Send payments recorded in RestoreAssist to Xero (CRM audit fix 2, 17/12/2026).
 *
 * Before this, a bank transfer recorded here, or a card payment taken on the
 * client's invoice link, never reached Xero: Xero kept showing the invoice as
 * unpaid and the bookkeeper chased a client who had already paid.
 *
 * Rules:
 *  - Off until the business owner switches it on (pushPaymentsToXero), and
 *    only while the Bookkeeping add-on is active.
 *  - Only payments recorded on or after the moment it was switched on
 *    (pushPaymentsFrom), so a payment the bookkeeper already typed into Xero
 *    is never sent a second time.
 *  - Only for invoices that are already in Xero (externalInvoiceId set).
 *  - Payments that came FROM an accounting system (method EXTERNAL) are never
 *    sent back.
 *  - The row is claimed (to SENDING) before the call, so two runs cannot send
 *    the same payment.
 *  - Never entered twice (RA-9211). A call can time out, or the run can die,
 *    after Xero took the payment, and Xero keeps an Idempotency-Key for a
 *    limited time only. So every payment sent carries a mark with its id in
 *    the Xero reference, and before any second try the invoice's payments in
 *    Xero are read: one with the mark is adopted, not sent again. When Xero
 *    cannot be read, nothing is sent.
 *  - Never abandoned (RA-9211). Xero refuses a payment until the bookkeeper
 *    approves the invoice there, and refuses a wrong account code until the
 *    owner corrects it. After MAX_QUICK_ATTEMPTS a payment is tried once a
 *    day. The last answer is kept on the payment row (externalPushError) and
 *    shown on the invoice.
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { requireAddon } from "@/lib/entitlements";
import { paymentSettingsOwnerId } from "@/lib/invoices/payment-settings";
import { XERO_REQUEST_TIMEOUT_MS } from "@/lib/integrations/xero/request-timeout";

/** Tries made on consecutive runs before a payment drops to once a day. */
export const MAX_QUICK_ATTEMPTS = 5;
/** A little under a day, so a daily try does not drift later each day. */
export const SLOW_RETRY_MS = 20 * 60 * 60 * 1000;
/**
 * A claim older than this belongs to a run that died. One claim covers one
 * payment and a handful of Xero calls of XERO_REQUEST_TIMEOUT_MS each.
 */
export const STALE_CLAIM_MS = 30 * 60 * 1000;
const BATCH = 25;
const XERO_API = "https://api.xero.com/api.xro/2.0";
const MAX_REFERENCE = 255;

export interface PushIntegration {
  id: string;
  userId: string;
  workspaceId: string | null;
  tenantId: string;
}

export interface PushStats {
  sent: number;
  failed: number;
  skipped: number;
}

interface XeroPayment {
  PaymentID?: string;
  Amount?: number;
  Reference?: string;
  Status?: string;
  ValidationErrors?: Array<{ Message?: string }>;
}

function xeroDate(d: Date): string {
  return new Date(d).toISOString().slice(0, 10);
}

/** The mark that names one RestoreAssist payment in Xero. */
export function paymentMark(paymentId: string): string {
  return `(RA ${paymentId})`;
}

/** The reference Xero shows; the mark is never the part that is cut. */
function xeroReference(text: string, paymentId: string): string {
  const mark = paymentMark(paymentId);
  return `${text.slice(0, MAX_REFERENCE - mark.length - 1)} ${mark}`;
}

/** Why a push cannot run for this integration's business, or null if it can. */
export async function pushBlockedReason(
  integration: PushIntegration,
): Promise<string | null> {
  const ownerId = await paymentSettingsOwnerId(integration.userId);
  const settings = await prisma.businessPaymentSettings.findUnique({
    where: { userId: ownerId },
    select: {
      pushPaymentsToXero: true,
      pushPaymentsFrom: true,
      xeroPaymentAccountCode: true,
    },
  });
  if (!settings?.pushPaymentsToXero || !settings.pushPaymentsFrom) return "off";
  if (!settings.xeroPaymentAccountCode) return "no-account-code";
  const addon = await requireAddon(integration.userId, "BOOKKEEPING");
  if (!addon.allowed) return "no-bookkeeping-addon";
  return null;
}

/** Payment rows that may be tried now. Shared by the read and the claim. */
function dueForPush(now: Date): Prisma.InvoicePaymentWhereInput[] {
  return [
    { externalPushStatus: null },
    { externalPushStatus: "PENDING" },
    {
      externalPushStatus: "FAILED",
      externalPushAttempts: { lt: MAX_QUICK_ATTEMPTS },
    },
    {
      externalPushStatus: "FAILED",
      updatedAt: { lt: new Date(now.getTime() - SLOW_RETRY_MS) },
    },
    {
      externalPushStatus: "SENDING",
      updatedAt: { lt: new Date(now.getTime() - STALE_CLAIM_MS) },
    },
  ];
}

export async function pushPaymentsToXero(
  integration: PushIntegration,
  accessToken: string,
): Promise<PushStats> {
  const stats: PushStats = { sent: 0, failed: 0, skipped: 0 };
  if (await pushBlockedReason(integration)) return stats;

  const ownerId = await paymentSettingsOwnerId(integration.userId);
  const settings = await prisma.businessPaymentSettings.findUnique({
    where: { userId: ownerId },
    select: { pushPaymentsFrom: true, xeroPaymentAccountCode: true },
  });
  if (!settings?.pushPaymentsFrom || !settings.xeroPaymentAccountCode) return stats;

  const payments = await prisma.invoicePayment.findMany({
    where: {
      externalPaymentId: null,
      paymentMethod: { not: "EXTERNAL" },
      createdAt: { gte: settings.pushPaymentsFrom },
      OR: dueForPush(new Date()),
      invoice: {
        userId: integration.userId,
        workspaceId: integration.workspaceId,
        externalInvoiceId: { not: null },
        externalSyncProvider: { in: ["XERO", "xero"] },
        // WRITTEN_OFF stays in: no payment can be recorded on one, so any it
        // has was received before the write-off and belongs in Xero.
        status: { notIn: ["CANCELLED", "REFUNDED"] },
      },
    },
    select: {
      id: true,
      amount: true,
      paymentDate: true,
      paymentMethod: true,
      reference: true,
      externalPushStatus: true,
      externalPushAttempts: true,
      invoice: { select: { externalInvoiceId: true, invoiceNumber: true } },
    },
    // Fewest tries first: payments Xero keeps refusing never hold up new ones.
    orderBy: [{ externalPushAttempts: "asc" }, { createdAt: "asc" }],
    take: BATCH,
  });

  for (const p of payments) {
    // Claim: only one caller moves this row to SENDING.
    const claimed = await prisma.invoicePayment.updateMany({
      where: {
        id: p.id,
        externalPaymentId: null,
        externalPushAttempts: p.externalPushAttempts,
        OR: dueForPush(new Date()),
      },
      data: {
        externalPushStatus: "SENDING",
        externalPushAttempts: { increment: 1 },
      },
    });
    if (claimed.count !== 1) {
      stats.skipped++;
      continue;
    }

    const externalInvoiceId = p.invoice!.externalInvoiceId!;
    let paymentId: string | null = null;
    let error: string | null = null;
    try {
      // Anything but a first try may already be in Xero.
      if (p.externalPushStatus !== null) {
        paymentId = await findInXero(
          integration,
          accessToken,
          externalInvoiceId,
          p.id,
          p.amount,
        );
      }
      if (!paymentId) {
        const result = await xeroCall(integration, accessToken, "/Payments", {
          method: "PUT",
          idempotencyKey: `restoreassist-payment-${p.id}`,
          body: {
            Payments: [
              {
                Invoice: { InvoiceID: externalInvoiceId },
                Account: { Code: settings.xeroPaymentAccountCode },
                Date: xeroDate(p.paymentDate),
                // Xero takes dollars; the row holds cents.
                Amount: p.amount / 100,
                Reference: xeroReference(
                  p.reference || `RestoreAssist ${p.invoice!.invoiceNumber}`,
                  p.id,
                ),
              },
            ],
          },
        });
        const first = result.data?.Payments?.[0];
        if (result.ok && first?.PaymentID && !first.ValidationErrors?.length) {
          paymentId = first.PaymentID;
        } else {
          error =
            first?.ValidationErrors?.map((v) => v.Message).filter(Boolean).join("; ") ||
            result.data?.Message ||
            `Xero answered ${result.status}`;
        }
      }
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }

    if (paymentId) {
      await prisma.invoicePayment.update({
        where: { id: p.id },
        data: {
          externalPaymentId: paymentId,
          externalProvider: "XERO",
          externalPushStatus: "SENT",
          externalPushError: null,
          externalPushedAt: new Date(),
        },
      });
      stats.sent++;
    } else {
      await prisma.invoicePayment.update({
        where: { id: p.id },
        data: {
          externalPushStatus: "FAILED",
          externalPushError: (error ?? "Unknown error").slice(0, 1000),
        },
      });
      stats.failed++;
    }
  }
  return stats;
}

interface XeroAnswer {
  ok: boolean;
  status: number;
  data: {
    Invoices?: Array<{ Payments?: XeroPayment[] }>;
    Payments?: XeroPayment[];
    Message?: string;
  } | null;
}

async function xeroCall(
  integration: PushIntegration,
  accessToken: string,
  path: string,
  send?: { method: "PUT"; idempotencyKey: string; body: unknown },
): Promise<XeroAnswer> {
  const res = await fetch(`${XERO_API}${path}`, {
    ...(send ? { method: send.method, body: JSON.stringify(send.body) } : {}),
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Xero-tenant-id": integration.tenantId,
      Accept: "application/json",
      ...(send
        ? {
            "Content-Type": "application/json",
            "Idempotency-Key": send.idempotencyKey,
          }
        : {}),
    },
    signal: AbortSignal.timeout(XERO_REQUEST_TIMEOUT_MS),
  });
  const data = (await res.json().catch(() => null)) as XeroAnswer["data"];
  return { ok: res.ok, status: res.status, data };
}

/**
 * The Xero id of this payment if an earlier try got through, or null when Xero
 * was read and does not have it. Throws when Xero could not be read, so the
 * caller does not send on a guess.
 */
async function findInXero(
  integration: PushIntegration,
  accessToken: string,
  externalInvoiceId: string,
  paymentId: string,
  amountCents: number,
): Promise<string | null> {
  const unread = (status: number) =>
    new Error(`Could not check Xero for an earlier try (Xero answered ${status})`);
  const answer = await xeroCall(
    integration,
    accessToken,
    `/Invoices/${externalInvoiceId}`,
  );
  const invoice = answer.data?.Invoices?.[0];
  if (!answer.ok || !invoice) throw unread(answer.status);

  for (const listed of invoice.Payments ?? []) {
    if (!listed.PaymentID) continue;
    if (
      typeof listed.Amount === "number" &&
      Math.round(listed.Amount * 100) !== amountCents
    ) {
      continue;
    }
    // The invoice may list a payment without its reference, so read it whole.
    const detail = await xeroCall(
      integration,
      accessToken,
      `/Payments/${listed.PaymentID}`,
    );
    const payment = detail.data?.Payments?.[0];
    if (!detail.ok || !payment) throw unread(detail.status);
    if (payment.Status === "DELETED") continue;
    if (payment.Reference?.includes(paymentMark(paymentId))) {
      return listed.PaymentID;
    }
  }
  return null;
}
