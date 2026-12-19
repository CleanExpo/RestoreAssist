import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { isReadyOAuthCandidate, OAUTH_CANDIDATE_WHERE, OAUTH_READY_PREFILTER_WHERE } from "@/lib/services/integrations/select-oauth";
import { verifyCronAuth } from "@/lib/cron/auth";
import { gateScheduledCall } from "@/lib/cron/cron-slots";
import { runCronJob } from "@/lib/cron/runner";
import { getValidXeroAccessToken } from "@/lib/services/xero/credentials";
import { processXeroWebhookBatch } from "@/lib/integrations/xero/webhook-processor";
import { pushPaymentsToXero } from "@/lib/integrations/xero/payment-push";
import { WebhookReclaimError } from "@/lib/jobs/webhook-reclaim";
import { ownerMayDispatchIntegrationWork } from "@/lib/integrations/subscription-guard";
import { partPaymentUpdate } from "@/lib/invoices/external-balance";

const MAX_XERO_INTEGRATIONS_PER_CRON_RUN = 100;

// RA-8426 — a claim this run holds must end before WEBHOOK_STALE_CLAIM_MS
// (10 minutes), or the next run would release a live claim. Keep it below.
export const maxDuration = 300;

/** Xero amounts are decimal dollars; Invoice amounts are integer cents. */
function xeroDollarsToCents(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.round(value * 100)
    : null;
}

/**
 * GET /api/cron/sync-xero-payments — Fallback payment reconciliation for Xero
 *
 * This cron job is the safety net for missed webhook events (Xero webhooks can
 * fail or be delayed). It:
 *   1. Processes any PENDING WebhookEvent rows via the webhook-processor (RA-871).
 *   2. Polls Xero for AUTHORISED invoices that should now be PAID (up to 50 per run).
 *
 * Called by Vercel Cron (every 15 min): * /15 * * * * (RA-6964 — wired into
 * vercel.json; the route existed but was never scheduled, so this queue
 * only drained on a manual trigger).
 * Secured by CRON_SECRET bearer token via verifyCronAuth (timing-safe comparison).
 *
 * Integration rule: sync failures NEVER block user-facing operations.
 * This route returns 200 with structured stats, except when the stale-claim
 * reclaim fails (RA-8481): that fails the run so monitoring sees it.
 */
export async function GET(request: NextRequest) {
  const authError = verifyCronAuth(request);
  if (authError) return authError;
  const refused = await gateScheduledCall(request, "sync-xero-payments");
  if (refused) return refused;

  // RA-1315: wrap in runCronJob as a guard against overlapping 15-minute cron
  // invocations (e.g. during a slow Xero poll). RA-7774: it checks for a
  // running row and creates one under a per-job advisory lock, so two
  // invocations that start together cannot both reconcile.
  const jobResult = await runCronJob("sync-xero-payments", async () => {
    return await syncXeroPaymentsOnce();
  });

  return NextResponse.json({
    success: true,
    ...jobResult,
    timestamp: new Date().toISOString(),
  });
}

async function syncXeroPaymentsOnce() {
  const stats = {
    webhookEventsProcessed: 0,
    webhookEventsFailed: 0,
    webhookEventsSkipped: 0,
    invoicesPolled: 0,
    invoicesMarkedPaid: 0,
    invoicesMarkedPartiallyPaid: 0,
    paymentsPushed: 0,
    paymentPushErrors: 0,
    integrationErrors: 0,
    invoiceErrors: 0,
  };

  // RA-8481 — a failed stale-claim reclaim is not a per-event problem: dead
  // claims stay PROCESSING and are never retried. The polling phase still
  // runs, then the error is rethrown so runCronJob records the run failed.
  let reclaimError: WebhookReclaimError | null = null;

  // ── Phase 1: Drain pending webhook events ────────────────────────────────
  try {
    const batchResult = await processXeroWebhookBatch(50);
    stats.webhookEventsProcessed = batchResult.processed;
    stats.webhookEventsFailed = batchResult.failed;
    stats.webhookEventsSkipped = batchResult.skipped;
  } catch (err) {
    console.error("[Xero Payment Sync] Webhook batch processing error:", err);
    if (err instanceof WebhookReclaimError) reclaimError = err;
    // Non-fatal — continue to polling phase
  }

  // ── Phase 2: Fallback polling — find AUTHORISED invoices and check if paid ─
  const xeroIntegrations = await prisma.integration.findMany({
    where: {
      ...OAUTH_CANDIDATE_WHERE,
      provider: "XERO",
      // RA-8446: readiness is getOAuthReadiness's answer, not status === CONNECTED.
      ...OAUTH_READY_PREFILTER_WHERE,
    },
    select: {
      name: true, icon: true, config: true, workspaceId: true,
      tokenExpiresAt: true, realmId: true, companyId: true,
      id: true,
      provider: true, tenantId: true, status: true,
      userId: true,
    },
    orderBy: { createdAt: "asc" },
    take: MAX_XERO_INTEGRATIONS_PER_CRON_RUN,
  });

  for (const integration of xeroIntegrations) {
    // The owner refuses a row with no Xero organisation (tenantId).
    if (!isReadyOAuthCandidate(integration, "XERO") || !integration.tenantId) continue;

    try {
      // D-030: skip (never delete or re-status) a row whose owner has no
      // integration access now, before any call to Xero; a check that fails
      // is counted below like any integration error.
      if (!(await ownerMayDispatchIntegrationWork(integration, "Xero Payment Sync"))) continue;

      // Service-layer credentials result — log + continue on failure so a single
      // disconnected integration doesn't abort the rest of the cron run.
      const credResult = await getValidXeroAccessToken(integration.id, { expectedTenantId: integration.tenantId ?? undefined, expectedUserId: integration.userId, expectedWorkspaceId: integration.workspaceId });
      if (!credResult.ok) {
        stats.integrationErrors++;
        console.error("[CronSyncXeroPayments]", {
          integrationId: integration.id,
          reason: credResult.reason,
          detail: credResult.detail,
        });
        continue;
      }
      const accessToken = credResult.data;

      // CRM audit fix 2: send payments recorded in RestoreAssist to Xero
      // first, so the poll below reads Xero's updated balance. Off unless the
      // business switched it on with the Bookkeeping add-on active.
      try {
        const pushed = await pushPaymentsToXero(
          { id: integration.id, userId: integration.userId, workspaceId: integration.workspaceId, tenantId: integration.tenantId },
          accessToken,
        );
        stats.paymentsPushed += pushed.sent;
        stats.paymentPushErrors += pushed.failed;
      } catch (pushErr) {
        stats.paymentPushErrors++;
        console.error("[Xero Payment Sync] payment push failed:", pushErr);
      }

      // Find local invoices that are AUTHORISED (sent to Xero) but not yet PAID,
      // limited to 50 per integration to stay within cron time budget
      const pendingInvoices = await prisma.invoice.findMany({
        where: {
          userId: integration.userId,
          workspaceId: integration.workspaceId,
          // VIEWED too: a client opening the invoice link moves it off SENT,
          // and it was then never polled again (CRM audit, 17/12/2026).
          status: { in: ["SENT", "VIEWED", "OVERDUE", "PARTIALLY_PAID"] },
          externalInvoiceId: { not: null },
          externalSyncProvider: { in: ["XERO", "xero"] },
        },
        select: {
          id: true,
          externalInvoiceId: true,
          status: true,
          totalIncGST: true,
          amountPaid: true,
          amountDue: true,
        },
        take: 50,
        orderBy: { updatedAt: "asc" }, // oldest-first: most likely to be paid
      });

      stats.invoicesPolled += pendingInvoices.length;

      for (const invoice of pendingInvoices) {
        if (!invoice.externalInvoiceId) continue;

        try {
          // Poll Xero for the current invoice status
          const res = await fetch(
            `https://api.xero.com/api.xro/2.0/Invoices/${invoice.externalInvoiceId}`,
            {
              headers: {
                Authorization: `Bearer ${accessToken}`,
                "Xero-tenant-id": integration.tenantId!,
                Accept: "application/json",
              },
            },
          );

          if (!res.ok) {
            // 404 means the invoice was deleted/voided in Xero — skip gracefully
            if (res.status === 404) {
              console.warn(
                `[Xero Payment Sync] Invoice ${invoice.externalInvoiceId} not found in Xero (404) — skipping`,
              );
              continue;
            }
            throw new Error(
              `Xero API ${res.status} for invoice ${invoice.externalInvoiceId}`,
            );
          }

          const data = await res.json();
          if (!Array.isArray(data?.Invoices) || data.Invoices.length !== 1 || !data.Invoices[0]) {
            throw new Error("Xero returned an invalid invoice response");
          }
          const xeroInvoice = data.Invoices[0];

          // A voided or deleted invoice also owes 0 in Xero, but nobody paid it.
          if (xeroInvoice.Status === "VOIDED" || xeroInvoice.Status === "DELETED") {
            continue;
          }

          // Xero status PAID or AmountDue === 0 means fully settled
          if (xeroInvoice.Status === "PAID" || xeroInvoice.AmountDue === 0) {
            // RA-7645: carry Xero's own figures (dollars) as cents. Not
            // totalIncGST: a credit note can settle part of an invoice, so
            // the amount actually paid may be less than the total.
            const amountPaid = xeroDollarsToCents(xeroInvoice.AmountPaid);
            await prisma.invoice.update({
              where: { id: invoice.id, userId: integration.userId, workspaceId: integration.workspaceId, externalInvoiceId: invoice.externalInvoiceId, externalSyncProvider: { in: ["XERO", "xero"] } },
              data: {
                status: "PAID",
                paidDate: xeroInvoice.FullyPaidOnDate
                  ? new Date(xeroInvoice.FullyPaidOnDate)
                  : new Date(),
                ...(amountPaid === null ? {} : { amountPaid }),
                amountDue: xeroDollarsToCents(xeroInvoice.AmountDue) ?? 0,
              },
            });
            stats.invoicesMarkedPaid++;
            console.log(
              `[Xero Payment Sync] Polled PAID → invoice ${invoice.id} (Xero ${invoice.externalInvoiceId})`,
            );
          } else {
            // CRM audit fix 6: a part-payment in Xero left the invoice at SENT
            // here, so it was chased for the full amount. partPaymentUpdate
            // owns what Xero's figure may change (RA-9211).
            // Paid or credited, not merely a lower balance: Xero can round a
            // total a cent below ours, and that is not a payment.
            const settled =
              (xeroDollarsToCents(xeroInvoice.AmountPaid) ?? 0) +
              (xeroDollarsToCents(xeroInvoice.AmountCredited) ?? 0);
            const amountDue = xeroDollarsToCents(xeroInvoice.AmountDue);
            const change =
              settled > 0 && amountDue !== null
                ? partPaymentUpdate(invoice, amountDue)
                : null;
            if (change) {
              // Only over the balance read above: a payment recorded while
              // Xero was answering wins, and the next run looks again.
              const written = await prisma.invoice.updateMany({
                where: { id: invoice.id, userId: integration.userId, workspaceId: integration.workspaceId, externalInvoiceId: invoice.externalInvoiceId, externalSyncProvider: { in: ["XERO", "xero"] }, status: invoice.status, amountPaid: invoice.amountPaid, amountDue: invoice.amountDue },
                data: change,
              });
              stats.invoicesMarkedPartiallyPaid += written.count;
            }
          }
        } catch (invoiceErr) {
          stats.invoiceErrors++;
          // Single-invoice error — log and continue; do not abort the integration run
          console.error(
            `[Xero Payment Sync] Error checking invoice ${invoice.id}:`,
            invoiceErr,
          );
        }
      }
    } catch (integrationErr) {
      stats.integrationErrors++;
      console.error(
        `[Xero Payment Sync] Error processing integration ${integration.id}:`,
        integrationErr,
      );
      // Do not abort — process remaining integrations
    }
  }

  if (reclaimError) throw reclaimError;

  return {
    itemsProcessed: stats.webhookEventsProcessed + stats.invoicesMarkedPaid,
    metadata: stats,
  };
}

/**
 * POST /api/cron/sync-xero-payments — Manual trigger (same auth, useful for testing)
 */
export async function POST(request: NextRequest) {
  return GET(request);
}
