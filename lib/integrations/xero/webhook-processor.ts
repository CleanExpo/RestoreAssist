/**
 * RA-871: Xero Webhook Processor
 *
 * Processes PENDING WebhookEvent rows written by /api/webhooks/xero.
 * Handles the events that can change an invoice here:
 *   - invoice.created / updated / paid and payment.created / updated → read
 *     the invoice's own record in Xero and bring ours up to it
 *   - invoice.created / updated also put it on the sync list
 *
 * Called by /api/cron/sync-xero-payments (and directly from tests).
 * Events are marked COMPLETED, SKIPPED or FAILED. A run that dies before it
 * writes the outcome leaves the row PROCESSING; reclaimStaleWebhookEvents
 * releases it at the start of a later batch (RA-8426).
 */

import { createHmac, timingSafeEqual } from "crypto";
import type { Integration } from "@prisma/client";
import { isReadyOAuthCandidate, OAUTH_CREDENTIAL_PRESENT_WHERE } from "@/lib/services/integrations/select-oauth";
import { MAX_WEBHOOK_CANDIDATES, resolveReadyWebhookIntegration, type NotReadyReason } from "@/lib/integrations/webhook-binding";
import { reclaimStaleWebhookEvents } from "@/lib/jobs/webhook-reclaim";
import { prisma } from "@/lib/prisma";
import {
  OWNER_NO_INTEGRATION_ACCESS_MESSAGE,
  ownerMayDispatchIntegrationWork,
} from "@/lib/integrations/subscription-guard";
import { queueInvoiceSync } from "@/lib/integrations/sync-queue";
import { getValidXeroAccessToken } from "@/lib/services/xero/credentials";
import { reconcileXeroInvoice } from "@/lib/integrations/xero/reconcile-invoice";
import { XERO_REQUEST_TIMEOUT_MS } from "@/lib/integrations/xero/request-timeout";
import {
  XERO_DRAIN_INVOICE_PAID_TYPES,
  XERO_DRAIN_INVOICE_UPDATE_TYPES,
  isOneOf,
} from "@/lib/integrations/webhook-event-types";

/** Identity metadata only. Legacy config stays internal: never log or serialize it. */
export const XERO_WEBHOOK_INTEGRATION_SELECT = {
  id: true,
  userId: true,
  workspaceId: true,
  provider: true,
  name: true,
  icon: true,
  config: true,
  tenantId: true,
  status: true,
} as const;

export const MAX_XERO_WEBHOOK_TENANT_CANDIDATES = MAX_WEBHOOK_CANDIDATES;

/**
 * The queued event's tenant is still this connection's, and the readiness
 * owner calls it ready. Only for a row read under OAUTH_CREDENTIAL_PRESENT_WHERE.
 */
function isReadyForTenant(integration: XeroWebhookIntegration, tenantId: unknown): boolean {
  return typeof tenantId === "string" && tenantId.trim().length > 0 &&
    integration.tenantId === tenantId && isReadyOAuthCandidate(integration, "XERO");
}

type XeroWebhookIntegration = Pick<Integration, keyof typeof XERO_WEBHOOK_INTEGRATION_SELECT>;
export type XeroWebhookBindingResult =
  | { ok: true; data: XeroWebhookIntegration }
  | { ok: false; reason: "UNKNOWN_TENANT" | "AMBIGUOUS_TENANT" }
  | { ok: false; reason: "NOT_READY"; detail: NotReadyReason };

/**
 * Resolve one event's tenant without choosing an arbitrary local account.
 * RA-8446: the connection must be one getOAuthReadiness calls ready, not one
 * whose raw status is CONNECTED. See lib/integrations/webhook-binding.ts for
 * what happens to an event whose only match is not ready.
 */
export async function resolveXeroWebhookBinding(
  tenantId: string,
  findCandidates: (tenantId: string) => Promise<XeroWebhookIntegration[]>,
  findCredentialPresentIds: (ids: string[]) => Promise<Set<string>>,
): Promise<XeroWebhookBindingResult> {
  if (typeof tenantId !== "string" || !tenantId.trim()) return { ok: false, reason: "UNKNOWN_TENANT" };
  const result = await resolveReadyWebhookIntegration({
    provider: "XERO",
    rows: await findCandidates(tenantId),
    matches: row => row.tenantId === tenantId,
    credentialPresentIds: findCredentialPresentIds,
  });
  if (result.ok || result.reason === "NOT_READY") return result;
  return { ok: false, reason: result.reason === "AMBIGUOUS" ? "AMBIGUOUS_TENANT" : "UNKNOWN_TENANT" };
}

function invoiceScope(integration: XeroWebhookIntegration, externalInvoiceId: string) {
  return {
    externalInvoiceId,
    externalSyncProvider: { in: ["XERO", "xero"] },
    userId: integration.userId,
    // Null is a scope too. Omitting it could match a different workspace.
    workspaceId: integration.workspaceId,
  };
}

/** The invoice isn't linked yet, but one is being sent now. Read it again soon. */
class LinkOnItsWayError extends Error {}

/** Longer than a sync takes (app/api/invoices/[id]/sync). */
const SYNCING_MS = 5 * 60_000;

/** Our invoice for one in Xero, with the scope every later write repeats. */
async function findLinkedInvoice(integration: XeroWebhookIntegration, xeroInvoiceId: string) {
  const scope = invoiceScope(integration, xeroInvoiceId);
  const find = () => prisma.invoice.findFirst({ where: scope, select: { id: true } });
  const linked = await find();
  if (linked) return { ...linked, scope };

  // Xero can tell us before the sync that made it has saved its id here.
  const sending = await prisma.invoice.findFirst({
    where: {
      userId: integration.userId,
      workspaceId: integration.workspaceId,
      externalSyncStatus: "PENDING",
      updatedAt: { gt: new Date(Date.now() - SYNCING_MS) },
    },
    select: { id: true },
  });
  if (sending) throw new LinkOnItsWayError();
  // It can have been saved between the two looks.
  const since = await find();
  return since && { ...since, scope };
}

/**
 * RA-871: Verify a Xero webhook HMAC-SHA256 signature (timing-safe).
 *
 * @param rawBody  The raw request body as UTF-8 string (do NOT parse JSON first).
 * @param signatureHeader The value of the `x-xero-signature` header (base64).
 * @param webhookKey The shared secret from the Xero Developer portal.
 * @returns true iff the signature matches; false for any error path.
 */
export function verifyXeroWebhookSignature(
  rawBody: string,
  signatureHeader: string | null | undefined,
  webhookKey: string | null | undefined,
): boolean {
  if (!signatureHeader || !webhookKey) return false;
  try {
    const expected = createHmac("sha256", webhookKey)
      .update(rawBody)
      .digest("base64");
    const sigBuf = Buffer.from(signatureHeader, "base64");
    const expBuf = Buffer.from(expected, "base64");
    if (sigBuf.length !== expBuf.length) return false;
    return timingSafeEqual(sigBuf, expBuf);
  } catch {
    // Malformed base64 or other buffer error — treat as invalid
    return false;
  }
}

interface XeroWebhookPayload {
  /** What Xero itself sends. Older stored events have resourceType. */
  eventCategory?: string;
  eventType?: string;
  resourceType?: string;
  resourceId?: string; // Xero InvoiceID or PaymentID
  tenantId?: string;
  eventDateUtc?: string;
}

interface ProcessBatchResult {
  processed: number;
  failed: number;
  skipped: number;
}

/**
 * Process a batch of PENDING Xero webhook events.
 * @param maxEvents Maximum events to process per invocation (default 50).
 */
export async function processXeroWebhookBatch(
  maxEvents = 50,
): Promise<ProcessBatchResult> {
  const result: ProcessBatchResult = { processed: 0, failed: 0, skipped: 0 };

  // RA-8426 — release claims left PROCESSING by a run that died, before
  // selecting PENDING rows; otherwise they are never selected again.
  await reclaimStaleWebhookEvents();

  // Claim a batch — transition PENDING → PROCESSING atomically per event
  const events = await prisma.webhookEvent.findMany({
    where: {
      provider: "XERO",
      status: "PENDING",
    },
    take: maxEvents,
    orderBy: { createdAt: "asc" },
    select: { id: true, integrationId: true, eventType: true, payload: true },
  });

  for (const event of events) {
    // RA-1332 — atomic claim: SELECT + UPDATE was TOCTOU-racy because two
    // concurrent batch runs could both pick the same PENDING row before
    // either updated it. Use updateMany with a status=PENDING guard so the
    // transition is a single atomic CAS. If count === 0, another instance
    // already claimed this row — skip cleanly.
    const claim = await prisma.webhookEvent.updateMany({
      where: { id: event.id, status: "PENDING" },
      data: { status: "PROCESSING" },
    });
    if (claim.count === 0) {
      // Another worker claimed this event between our SELECT and now.
      result.skipped++;
      continue;
    }

    try {
      const payload = event.payload as XeroWebhookPayload;
      const eventType = event.eventType; // normalised in webhook route
      // The queued event may predate a disconnect, tenant change, or identity
      // correction. Re-read its binding immediately before dispatch, without tokens.
      // RA-8446: stored credentials are tested in SQL (no token read), so a
      // row without them is not found; the owner decides the rest.
      const integration = await prisma.integration.findUnique({
        where: { id: event.integrationId, accessToken: OAUTH_CREDENTIAL_PRESENT_WHERE.accessToken },
        select: XERO_WEBHOOK_INTEGRATION_SELECT,
      });
      if (!integration || !isReadyForTenant(integration, payload?.tenantId)) {
        throw new Error("Xero webhook tenant/integration binding is no longer valid");
      }
      // D-030: the owner may no longer have integration access (a trial that
      // ended). Close the event as SKIPPED rather than leave it at the head of
      // the queue, and leave the Integration row alone.
      if (!(await ownerMayDispatchIntegrationWork(integration, "Xero Webhook"))) {
        await prisma.webhookEvent.update({
          where: { id: event.id },
          data: { status: "SKIPPED", processedAt: new Date(), errorMessage: OWNER_NO_INTEGRATION_ACCESS_MESSAGE },
        });
        result.skipped++;
        continue;
      }

      // RA-8427: accept lists are owned by lib/integrations/webhook-event-types.ts.
      if (isOneOf(XERO_DRAIN_INVOICE_UPDATE_TYPES, eventType)) {
        await handleXeroEvent(payload, integration, event.id, { queue: true });
      } else if (isOneOf(XERO_DRAIN_INVOICE_PAID_TYPES, eventType)) {
        await handleXeroEvent(payload, integration, event.id);
      } else {
        // Unrecognised event type — skip cleanly, no retry needed
        await prisma.webhookEvent.update({
          where: { id: event.id },
          // errorMessage: null clears a reclaim note left by an earlier
          // interrupted attempt (RA-8426).
          data: { status: "SKIPPED", processedAt: new Date(), errorMessage: null },
        });
        result.skipped++;
        continue;
      }

      await prisma.webhookEvent.update({
        where: { id: event.id },
        data: { status: "COMPLETED", processedAt: new Date(), errorMessage: null },
      });
      result.processed++;
    } catch (err) {
      if (err instanceof LinkOnItsWayError) {
        await prisma.webhookEvent.update({
          where: { id: event.id },
          data: { status: "PENDING", errorMessage: null },
        });
        result.skipped++;
        continue;
      }
      const message = err instanceof Error ? err.message : String(err);
      await prisma.webhookEvent.update({
        where: { id: event.id },
        data: { status: "FAILED", errorMessage: message },
      });
      result.failed++;
    }
  }

  return result;
}

/**
 * An event only says that something changed. What changed is read from Xero:
 * for a payment, which invoice it is on, and then the invoice itself.
 */
async function handleXeroEvent(
  payload: XeroWebhookPayload,
  integration: XeroWebhookIntegration,
  webhookEventId: string,
  options: { queue?: boolean } = {},
): Promise<void> {
  const resourceId = payload.resourceId;
  if (!resourceId) throw new Error("Xero event missing resourceId");

  let read: XeroReader | null = null;
  let xeroInvoiceId = resourceId;
  let paymentId: string | undefined;
  // RA-1277: a payment event carries a PaymentID, never an InvoiceID.
  if (String(payload.eventCategory ?? payload.resourceType).toUpperCase() === "PAYMENT") {
    read = await xeroReader(integration);
    const payment = (await read(`Payments/${resourceId}`))?.Payments?.[0];
    if (String(payment?.PaymentID).toLowerCase() !== resourceId.toLowerCase()) {
      throw new Error(`Xero did not return payment ${resourceId}`);
    }
    if (!payment.Invoice?.InvoiceID) {
      console.warn(`[Xero Webhook] payment ${resourceId} is not on an invoice: skipping`);
      return;
    }
    xeroInvoiceId = payment.Invoice.InvoiceID;
    if (payment.Status === "AUTHORISED") paymentId = resourceId;
  }

  const invoice = await findLinkedInvoice(integration, xeroInvoiceId);
  if (!invoice) {
    // Not one of ours: it was made in Xero itself.
    console.warn(`[Xero Webhook] no invoice here for Xero ID ${xeroInvoiceId}: skipping`);
    return;
  }

  // Deduplication in queueInvoiceSync will no-op if already queued.
  if (options.queue) await queueInvoiceSync(invoice.id, "XERO", "NORMAL");

  const reader = read ?? (await xeroReader(integration));
  const outcome = await reconcileXeroInvoice({
    readInvoice: () => reader(`Invoices/${xeroInvoiceId}`),
    invoiceId: invoice.id,
    invoiceScope: invoice.scope,
    xeroInvoiceId,
    webhookEventId,
    paymentId,
  });
  console.log(`[Xero Webhook] invoice ${invoice.id}: ${outcome}`);
}

type XeroReader = (path: string) => Promise<any>;

/** Reads this connection's Xero organisation. Throws, so the event is FAILED. */
async function xeroReader(integration: XeroWebhookIntegration): Promise<XeroReader> {
  const integrationId = integration.id;
  const tenantId = integration.tenantId;
  if (!tenantId) {
    throw new Error(`Integration ${integrationId} missing tenantId`);
  }

  // Service-layer credentials result — preserve throw-based contract so the
  // outer batch loop marks the event FAILED (with the detail in errorMessage).
  const credResult = await getValidXeroAccessToken(integrationId, { expectedTenantId: tenantId, expectedUserId: integration.userId, expectedWorkspaceId: integration.workspaceId });
  if (!credResult.ok) {
    console.error("[XeroWebhookProcessor]", {
      integrationId,
      reason: credResult.reason,
      detail: credResult.detail,
    });
    throw new Error(
      `Xero credentials unavailable (${credResult.reason}): ${credResult.detail ?? "no detail"}`,
    );
  }
  const accessToken = credResult.data;

  return async (path) => {
    const res = await fetch(`https://api.xero.com/api.xro/2.0/${path}`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Xero-tenant-id": tenantId,
        Accept: "application/json",
      },
      // RA-8426: an unbounded call could hold this claim past
      // WEBHOOK_STALE_CLAIM_MS and let a later run release it while live.
      signal: AbortSignal.timeout(XERO_REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) {
      throw new Error(`Xero API error ${res.status} for ${path}`);
    }
    return res.json();
  };
}
