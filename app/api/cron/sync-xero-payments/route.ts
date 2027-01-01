import { NextRequest, NextResponse } from "next/server";
import { closeLeftOpenCheckouts } from "@/lib/invoices/left-open-checkouts";
import { prisma } from "@/lib/prisma";
import { isReadyOAuthCandidate, OAUTH_CANDIDATE_WHERE, OAUTH_READY_PREFILTER_WHERE } from "@/lib/services/integrations/select-oauth";
import { verifyCronAuth } from "@/lib/cron/auth";
import { gateScheduledCall } from "@/lib/cron/cron-slots";
import { runCronJob } from "@/lib/cron/runner";
import { getValidXeroAccessToken } from "@/lib/services/xero/credentials";
import { processXeroWebhookBatch } from "@/lib/integrations/xero/webhook-processor";
import { pushPaymentsToXero } from "@/lib/integrations/xero/payment-push";
import { readXeroInvoiceRecord } from "@/lib/integrations/xero/invoice-balance";
import { applyExternalBalance } from "@/lib/invoices/external-payment";
import { WebhookReclaimError } from "@/lib/jobs/webhook-reclaim";
import { ownerMayDispatchIntegrationWork } from "@/lib/integrations/subscription-guard";

const MAX_XERO_INTEGRATIONS_PER_CRON_RUN = 100;

// RA-8426 — a claim this run holds must end before WEBHOOK_STALE_CLAIM_MS
// (10 minutes), or the next run would release a live claim. Keep it below.
export const maxDuration = 300;

/**
 * GET /api/cron/sync-xero-payments — Fallback payment reconciliation for Xero
 *
 * This cron job is the safety net for missed webhook events (Xero webhooks can
 * fail or be delayed). It:
 *   1. Processes any PENDING WebhookEvent rows via the webhook-processor (RA-871).
 *   2. Polls Xero for AUTHORISED invoices that should now be PAID (up to 50 per run).
 *
 * Before both, and for every business with or without Xero, it closes payment
 * pages that no longer match their invoice (lib/invoices/left-open-checkouts.ts).
 *
 * Called by Vercel Cron (every 15 min): * /15 * * * * (RA-6964 — wired into
 * vercel.json; the route existed but was never scheduled, so this queue
 * only drained on a manual trigger).
 * Secured by CRON_SECRET bearer token via verifyCronAuth (timing-safe comparison).
 *
 * Integration rule: sync failures NEVER block user-facing operations.
 * This route returns 200 with structured stats, except when the stale-claim
 * reclaim fails (RA-8481) or the payment pages cannot be checked: those fail
 * the run so monitoring sees it.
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
    checkoutsChecked: 0,
    webhookEventsProcessed: 0,
    webhookEventsFailed: 0,
    webhookEventsSkipped: 0,
    invoicesPolled: 0,
    invoicesMarkedPaid: 0,
    paymentsPushed: 0,
    paymentPushErrors: 0,
    integrationErrors: 0,
    invoiceErrors: 0,
  };

  // ── Phase 0: Close payment pages a stopped writer left open ──────────────
  // First, so nothing below can delay it or stop it. Its own failure must not
  // stop payments syncing, so it is rethrown at the end.
  let checkoutError: unknown = null;
  try {
    stats.checkoutsChecked = await closeLeftOpenCheckouts();
  } catch (err) {
    console.error("[Xero Payment Sync] Could not check open payment pages:", err);
    checkoutError = err ?? new Error("Open payment pages could not be checked");
  }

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

          const { voided, ...record } = readXeroInvoiceRecord(
            await res.json(),
            invoice.externalInvoiceId,
          );

          // Nothing owing means settled in Xero, unless it was voided there.
          if (record.amountDueCents === 0 && !voided) {
            // RA-7645: Xero's own figures, not totalIncGST: a credit note can
            // settle part of an invoice. RA-8807: the owner writes the
            // InvoicePayment row for the money and the evidence for the credit.
            const outcome = await applyExternalBalance({
              invoiceId: invoice.id,
              invoiceScope: { userId: integration.userId, workspaceId: integration.workspaceId, externalInvoiceId: invoice.externalInvoiceId, externalSyncProvider: { in: ["XERO", "xero"] } },
              provider: "XERO",
              externalInvoiceId: invoice.externalInvoiceId,
              balance: { ...record, paidAt: record.settledAt ?? new Date() },
            });
            if (outcome !== "settled") continue;
            stats.invoicesMarkedPaid++;
            console.log(
              `[Xero Payment Sync] Polled PAID → invoice ${invoice.id} (Xero ${invoice.externalInvoiceId})`,
            );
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
  if (checkoutError) throw checkoutError;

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
