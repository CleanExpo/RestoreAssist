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
 *  - Idempotent: Xero's Idempotency-Key header carries the payment id, and the
 *    row is claimed (PENDING -> SENDING) before the call, so two runs cannot
 *    send the same payment.
 *  - Up to 5 attempts; the last error is kept on the payment row
 *    (externalPushError) and shown on the invoice.
 */
import { prisma } from "@/lib/prisma";
import { requireAddon } from "@/lib/entitlements";
import { paymentSettingsOwnerId } from "@/lib/invoices/payment-settings";

export const MAX_PUSH_ATTEMPTS = 5;
const BATCH = 25;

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

function xeroDate(d: Date): string {
  return new Date(d).toISOString().slice(0, 10);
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
      externalPushAttempts: { lt: MAX_PUSH_ATTEMPTS },
      OR: [{ externalPushStatus: null }, { externalPushStatus: { in: ["PENDING", "FAILED"] } }],
      invoice: {
        userId: integration.userId,
        workspaceId: integration.workspaceId,
        externalInvoiceId: { not: null },
        externalSyncProvider: { in: ["XERO", "xero"] },
      },
    },
    select: {
      id: true,
      amount: true,
      paymentDate: true,
      paymentMethod: true,
      reference: true,
      externalPushAttempts: true,
      invoice: { select: { externalInvoiceId: true, invoiceNumber: true } },
    },
    orderBy: { createdAt: "asc" },
    take: BATCH,
  });

  for (const p of payments) {
    // Claim: only one caller moves this row to SENDING.
    const claimed = await prisma.invoicePayment.updateMany({
      where: {
        id: p.id,
        externalPaymentId: null,
        externalPushAttempts: p.externalPushAttempts,
        OR: [{ externalPushStatus: null }, { externalPushStatus: { in: ["PENDING", "FAILED"] } }],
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

    const body = {
      Payments: [
        {
          Invoice: { InvoiceID: p.invoice!.externalInvoiceId },
          Account: { Code: settings.xeroPaymentAccountCode },
          Date: xeroDate(p.paymentDate),
          // Xero takes dollars; the row holds cents.
          Amount: p.amount / 100,
          Reference: (p.reference || `RestoreAssist ${p.invoice!.invoiceNumber}`).slice(0, 255),
        },
      ],
    };

    let paymentId: string | null = null;
    let error: string | null = null;
    try {
      const res = await fetch("https://api.xero.com/api.xro/2.0/Payments", {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Xero-tenant-id": integration.tenantId,
          "Content-Type": "application/json",
          Accept: "application/json",
          "Idempotency-Key": `restoreassist-payment-${p.id}`,
        },
        body: JSON.stringify(body),
      });
      const data = (await res.json().catch(() => null)) as {
        Payments?: Array<{ PaymentID?: string; ValidationErrors?: Array<{ Message?: string }> }>;
        Message?: string;
      } | null;
      const first = data?.Payments?.[0];
      if (res.ok && first?.PaymentID && !first.ValidationErrors?.length) {
        paymentId = first.PaymentID;
      } else {
        error =
          first?.ValidationErrors?.map((v) => v.Message).filter(Boolean).join("; ") ||
          data?.Message ||
          `Xero answered ${res.status}`;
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
