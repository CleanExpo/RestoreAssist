import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { isReadyOAuthCandidate, OAUTH_CANDIDATE_WHERE, OAUTH_READY_PREFILTER_WHERE } from "@/lib/services/integrations/select-oauth";
import { queueInvoiceSync } from "@/lib/integrations/sync-queue";
import { processZohoSyncBatch } from "@/lib/integrations/zoho/queue";
import { verifyCronAuth } from "@/lib/cron/auth";
import { gateScheduledCall } from "@/lib/cron/cron-slots";
import { runCronJob } from "@/lib/cron/runner";
import { ownerMayDispatchIntegrationWork } from "@/lib/integrations/subscription-guard";

export const maxDuration = 300;

const MAX_INTEGRATIONS_PER_CRON_RUN = 100;
const MAX_INVOICES_PER_INTEGRATION = 50;

/**
 * GET /api/cron/sync-invoices — Hourly invoice-sync backstop (RA-7454)
 *
 * Scheduled in vercel.json as `0 * * * *`. Webhook + manual retry still
 * cover the live path; this sweep re-queues invoices that changed while an
 * integration was down or a webhook was missed.
 *
 * Wrapped in runCronJob so CronJobRun rows feed the watchdog.
 * Auth: CRON_SECRET via verifyCronAuth.
 */
export async function GET(request: NextRequest) {
  const authError = verifyCronAuth(request);
  if (authError) return authError;
  const refused = await gateScheduledCall(request, "sync-invoices");
  if (refused) return refused;

  const jobResult = await runCronJob("sync-invoices", syncInvoicesOnce);

  return NextResponse.json({
    success: true,
    ...jobResult,
    timestamp: new Date().toISOString(),
  });
}

/**
 * POST /api/cron/sync-invoices — Manual trigger (same auth + work as GET)
 */
export async function POST(request: NextRequest) {
  return GET(request);
}

async function syncInvoicesOnce() {
  const integrations = await prisma.integration.findMany({
    where: {
      ...OAUTH_CANDIDATE_WHERE,
      // RA-8446: readiness is getOAuthReadiness's answer, not status === CONNECTED.
      ...OAUTH_READY_PREFILTER_WHERE,
      provider: {
        in: ["XERO", "QUICKBOOKS", "MYOB"],
      },
    },
    select: {
      name: true, icon: true, config: true, workspaceId: true,
      tokenExpiresAt: true, realmId: true, companyId: true,
      id: true,
      provider: true, status: true,
      userId: true,
      tenantId: true, lastSyncAt: true,
    },
    orderBy: { createdAt: "asc" },
    take: MAX_INTEGRATIONS_PER_CRON_RUN,
  });

  const zoho = await drainZoho();

  if (integrations.length === 0) {
    return {
      itemsProcessed: 0,
      metadata: {
        integrations: 0,
        invoicesQueued: 0,
        zohoProcessed: zoho.processed,
        zohoFailed: zoho.failed,
        reason: "No active integrations",
      },
    };
  }

  let totalQueued = 0;

  for (const integration of integrations) {
    // A CONNECTED row with no organisation (tenantId / realmId) is not ready.
    if (!isReadyOAuthCandidate(integration)) continue;
    try {
      // D-030: a connection made during a trial stays CONNECTED after it
      // ends. Skip (never delete or re-status) a row whose owner has no
      // access now; a check that fails is logged below like any row error.
      if (!(await ownerMayDispatchIntegrationWork(integration, "Invoice Sync Cron"))) continue;
      const syncWindow =
        integration.lastSyncAt || new Date(Date.now() - 24 * 60 * 60 * 1000);

      const invoices = await prisma.invoice.findMany({
        where: {
          userId: integration.userId,
          workspaceId: integration.workspaceId,
          status: {
            not: "DRAFT",
          },
          updatedAt: {
            gte: syncWindow,
          },
          OR: [
            {
              externalInvoiceId: null,
            },
            {
              externalSyncProvider: {
                not: integration.provider,
              },
            },
            {
              updatedAt: {
                gte: integration.lastSyncAt || new Date(0),
              },
            },
          ],
        },
        select: {
          id: true,
          invoiceNumber: true,
          status: true,
        },
        orderBy: { updatedAt: "asc" },
        take: MAX_INVOICES_PER_INTEGRATION,
      });

      if (invoices.length === 0) {
        continue;
      }

      for (const invoice of invoices) {
        try {
          await queueInvoiceSync(invoice.id, integration.provider, "NORMAL");
          totalQueued++;
        } catch (error) {
          console.error(
            `[Invoice Sync Cron] Failed to queue invoice ${invoice.id}:`,
            error,
          );
        }
      }

      // Not on a connection made while these were being queued.
      await prisma.integration.updateMany({
        where: { id: integration.id, config: integration.config },
        data: { lastSyncAt: new Date() },
      });
    } catch (error) {
      console.error(
        `[Invoice Sync Cron] Error processing integration ${integration.id}:`,
        error,
      );
    }
  }

  return {
    itemsProcessed: totalQueued,
    metadata: {
      integrations: integrations.length,
      invoicesQueued: totalQueued,
      zohoProcessed: zoho.processed,
      zohoFailed: zoho.failed,
    },
  };
}

async function drainZoho(): Promise<{ processed: number; failed: number }> {
  try {
    return await processZohoSyncBatch();
  } catch (error) {
    console.error(
      "[Invoice Sync Cron] Zoho outbound drain failed",
      error instanceof Error ? error.message : "error",
    );
    return { processed: 0, failed: 0 };
  }
}
