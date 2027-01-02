import { NextRequest, NextResponse } from "next/server";
import { closeLeftOpenCheckouts } from "@/lib/invoices/left-open-checkouts";
import { prisma } from "@/lib/prisma";
import { isReadyOAuthCandidate, OAUTH_CANDIDATE_WHERE, OAUTH_READY_PREFILTER_WHERE } from "@/lib/services/integrations/select-oauth";
import { verifyCronAuth } from "@/lib/cron/auth";
import { gateScheduledCall } from "@/lib/cron/cron-slots";
import { runCronJob } from "@/lib/cron/runner";
import { getValidXeroAccessToken } from "@/lib/services/xero/credentials";
import { processXeroWebhookBatch } from "@/lib/integrations/xero/webhook-processor";
import { reconcileXeroInvoice } from "@/lib/integrations/xero/reconcile-invoice";
import { XERO_REQUEST_TIMEOUT_MS } from "@/lib/integrations/xero/request-timeout";
import { OUTSTANDING_STATUSES } from "@/lib/invoice-status";
import { WebhookReclaimError } from "@/lib/jobs/webhook-reclaim";
import { ownerMayDispatchIntegrationWork } from "@/lib/integrations/subscription-guard";

const MAX_XERO_INTEGRATIONS_PER_CRON_RUN = 100;
const INVOICES_PER_RUN = 50;
const RUN_EVERY_MS = 15 * 60_000;

/** The connected Xero organisation has no such invoice. */
class NotInXeroError extends Error {}

// RA-8426 — a claim this run holds must end before WEBHOOK_STALE_CLAIM_MS
// (10 minutes), or the next run would release a live claim. Keep it below.
export const maxDuration = 300;

/**
 * GET /api/cron/sync-xero-payments — Fallback payment reconciliation for Xero
 *
 * This cron job is the safety net for missed webhook events (Xero webhooks can
 * fail or be delayed). It:
 *   1. Processes any PENDING WebhookEvent rows via the webhook-processor (RA-871).
 *   2. Reads from Xero the invoices still being collected, up to 50 of each
 *      business per run and the next ones the run after, and records what was
 *      paid on them.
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

      const where = {
        userId: integration.userId,
        workspaceId: integration.workspaceId,
        status: { in: [...OUTSTANDING_STATUSES] },
        externalInvoiceId: { not: null },
        externalSyncProvider: { in: ["XERO", "xero"] },
      };
      // A page each run, to stay within the time there is. Which page follows
      // the clock, so an invoice nobody pays can't keep the others waiting.
      const pages = Math.ceil((await prisma.invoice.count({ where })) / INVOICES_PER_RUN);
      const pendingInvoices = await prisma.invoice.findMany({
        where,
        select: { id: true, externalInvoiceId: true },
        skip: pages > 1 ? (Math.floor(Date.now() / RUN_EVERY_MS) % pages) * INVOICES_PER_RUN : 0,
        take: INVOICES_PER_RUN,
        orderBy: { id: "asc" },
      });

      stats.invoicesPolled += pendingInvoices.length;

      for (const invoice of pendingInvoices) {
        const xeroInvoiceId = invoice.externalInvoiceId;
        if (!xeroInvoiceId) continue;

        try {
          const outcome = await reconcileXeroInvoice({
            readInvoice: async () => {
              const res = await fetch(`https://api.xero.com/api.xro/2.0/Invoices/${xeroInvoiceId}`, {
                headers: {
                  Authorization: `Bearer ${accessToken}`,
                  "Xero-tenant-id": integration.tenantId!,
                  Accept: "application/json",
                },
                signal: AbortSignal.timeout(XERO_REQUEST_TIMEOUT_MS),
              });
              if (res.status === 404) throw new NotInXeroError();
              if (!res.ok) throw new Error(`Xero API ${res.status} for invoice ${xeroInvoiceId}`);
              return res.json();
            },
            invoiceId: invoice.id,
            invoiceScope: { userId: integration.userId, workspaceId: integration.workspaceId, externalInvoiceId: xeroInvoiceId, externalSyncProvider: { in: ["XERO", "xero"] } },
            xeroInvoiceId,
          });
          if (outcome !== "settled") continue;
          stats.invoicesMarkedPaid++;
          console.log(
            `[Xero Payment Sync] Polled PAID → invoice ${invoice.id} (Xero ${xeroInvoiceId})`,
          );
        } catch (invoiceErr) {
          if (invoiceErr instanceof NotInXeroError) {
            // Deleted there, or in an organisation that was connected before.
            console.warn(`[Xero Payment Sync] Invoice ${xeroInvoiceId} not found in Xero: skipping`);
            continue;
          }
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
