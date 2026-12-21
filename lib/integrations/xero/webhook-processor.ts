/**
 * RA-871: Xero Webhook Processor
 *
 * Processes PENDING WebhookEvent rows written by /api/webhooks/xero.
 * Handles three event types that require local state changes:
 *   - invoice.updated  → re-queue the invoice for sync (picks up Xero edits)
 *   - invoice.paid     → mark local invoice as PAID
 *   - payment.created  → mark local invoice as PAID via payment reference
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
import { XERO_REQUEST_TIMEOUT_MS } from "@/lib/integrations/xero/request-timeout";
import { partPaymentUpdate } from "@/lib/invoices/external-balance";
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

function isAmount(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

/** Reads of an invoice whose balance moves while a Xero payment is applied. */
const MAX_BALANCE_ATTEMPTS = 3;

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
        await handleInvoiceUpdated(payload, integration);
      } else if (isOneOf(XERO_DRAIN_INVOICE_PAID_TYPES, eventType)) {
        await handleInvoicePaid(payload, integration);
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
 * Handle invoice.updated / invoice.created events.
 * Re-queues the invoice for sync so Xero's version is reconciled locally.
 */
async function handleInvoiceUpdated(
  payload: XeroWebhookPayload,
  integration: XeroWebhookIntegration,
): Promise<void> {
  const xeroInvoiceId = payload.resourceId;
  if (!xeroInvoiceId) {
    throw new Error(
      "invoice.updated event missing resourceId (Xero InvoiceID)",
    );
  }

  // Find the local invoice by its externalInvoiceId (set when originally synced to Xero)
  const invoice = await prisma.invoice.findFirst({
    where: invoiceScope(integration, xeroInvoiceId),
    select: { id: true, userId: true },
  });

  if (!invoice) {
    // Invoice not in our system — Xero may have created it directly; skip
    console.warn(
      `[Xero Webhook] invoice.updated for unknown Xero ID ${xeroInvoiceId} — skipping`,
    );
    return;
  }

  // Re-queue for sync — deduplication in queueInvoiceSync will no-op if already queued
  await queueInvoiceSync(invoice.id, "XERO", "NORMAL");
  console.log(
    `[Xero Webhook] invoice.updated → queued sync for invoice ${invoice.id}`,
  );
}

/**
 * Handle invoice.paid / payment.created events.
 * Marks the local invoice PAID and records the payment timestamp.
 */
async function handleInvoicePaid(
  payload: XeroWebhookPayload,
  integration: XeroWebhookIntegration,
): Promise<void> {
  // RA-1277: payment.created events ALWAYS have a resourceId (it's the
  // PaymentID, not the InvoiceID). The old gate `if (!resourceId)` never
  // fired, so every payment.created event was mistakenly treated as
  // invoice.paid and tried to match a local invoice on PaymentID ==
  // externalInvoiceId — which silently no-op'd (no match) or, worse,
  // matched the wrong invoice. Dispatch by resourceType instead.
  if (payload.resourceType === "PAYMENT") {
    await handlePaymentCreated(payload, integration);
    return;
  }

  const xeroInvoiceId = payload.resourceId;
  if (!xeroInvoiceId) {
    throw new Error("invoice.paid event missing resourceId (Xero InvoiceID)");
  }

  const invoice = await prisma.invoice.findFirst({
    where: invoiceScope(integration, xeroInvoiceId),
    select: { id: true, status: true, totalIncGST: true },
  });

  if (!invoice) {
    console.warn(
      `[Xero Webhook] invoice.paid for unknown Xero ID ${xeroInvoiceId} — skipping`,
    );
    return;
  }

  if (invoice.status === "PAID") {
    // Already marked paid — idempotent skip
    return;
  }

  // RA-855: invoice.paid means fully settled — set amountPaid = totalIncGST, amountDue = 0
  await prisma.invoice.update({
    where: { id: invoice.id, ...invoiceScope(integration, xeroInvoiceId) },
    data: {
      status: "PAID",
      paidDate: new Date(payload.eventDateUtc ?? Date.now()),
      amountPaid: invoice.totalIncGST ?? 0,
      amountDue: 0,
    },
  });

  console.log(
    `[Xero Webhook] invoice.paid → marked invoice ${invoice.id} as PAID`,
  );
}

/**
 * payment.created events carry a PaymentID rather than an InvoiceID.
 * Calls the Xero Payments endpoint to resolve the InvoiceID, then marks PAID.
 */
async function handlePaymentCreated(
  payload: XeroWebhookPayload,
  integration: XeroWebhookIntegration,
): Promise<void> {
  const paymentId = payload.resourceId;
  if (!paymentId) {
    throw new Error(
      "payment.created event missing resourceId (Xero PaymentID)",
    );
  }

  const integrationId = integration.id;
  if (!integration.tenantId) {
    throw new Error(`Integration ${integrationId} missing tenantId`);
  }

  // Service-layer credentials result — preserve throw-based contract so the
  // outer batch loop marks the event FAILED (with the detail in errorMessage).
  const credResult = await getValidXeroAccessToken(integrationId, { expectedTenantId: integration.tenantId, expectedUserId: integration.userId, expectedWorkspaceId: integration.workspaceId });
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

  // Resolve PaymentID → InvoiceID via Xero Payments API
  const res = await fetch(
    `https://api.xero.com/api.xro/2.0/Payments/${paymentId}`,
    {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Xero-tenant-id": integration.tenantId,
        Accept: "application/json",
      },
      // RA-8426: an unbounded call could hold this claim past
      // WEBHOOK_STALE_CLAIM_MS and let a later run release it while live.
      signal: AbortSignal.timeout(XERO_REQUEST_TIMEOUT_MS),
    },
  );

  if (!res.ok) {
    throw new Error(
      `Xero Payments API error ${res.status} for payment ${paymentId}`,
    );
  }

  const data = await res.json();
  const xeroPayment = data?.Payments?.[0];
  const xeroInvoiceId: string | undefined = xeroPayment?.Invoice?.InvoiceID;

  if (!xeroInvoiceId) {
    console.warn(
      `[Xero Webhook] payment.created — no InvoiceID on payment ${paymentId}; may be a non-invoice payment`,
    );
    return;
  }

  // RA-855: Use Xero's AmountDue as source of truth for remaining balance (in dollars → cents)
  // RA-9211: a payment may name its invoice without the balance. Nothing owing
  // must be a figure Xero gave, never a figure that was missing: read the
  // invoice itself, and fail the event (it is retried) when that has none.
  let amountDue: unknown = xeroPayment?.Invoice?.AmountDue;
  if (!isAmount(amountDue)) {
    const invoiceRes = await fetch(
      `https://api.xero.com/api.xro/2.0/Invoices/${xeroInvoiceId}`,
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Xero-tenant-id": integration.tenantId,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(XERO_REQUEST_TIMEOUT_MS),
      },
    );
    if (!invoiceRes.ok) {
      throw new Error(
        `Xero Invoices API error ${invoiceRes.status} for payment ${paymentId}`,
      );
    }
    amountDue = (await invoiceRes.json())?.Invoices?.[0]?.AmountDue;
  }
  if (!isAmount(amountDue)) {
    throw new Error(`Xero gave no amount owing for payment ${paymentId}`);
  }
  const amountDueCents = Math.round(amountDue * 100);

  // RA-9211: written only over the balance just read, so a payment recorded
  // here at the same moment is never lost; read again and retry when it moved.
  for (let attempt = 1; attempt <= MAX_BALANCE_ATTEMPTS; attempt++) {
    const invoice = await prisma.invoice.findFirst({
      where: invoiceScope(integration, xeroInvoiceId),
      select: {
        id: true,
        status: true,
        totalIncGST: true,
        amountPaid: true,
        amountDue: true,
      },
    });

    if (!invoice || invoice.status === "PAID") {
      return; // Not found or already paid — idempotent
    }

    const change =
      amountDueCents === 0
        ? {
            status: "PAID" as const,
            paidDate: new Date(payload.eventDateUtc ?? Date.now()),
            amountPaid: invoice.totalIncGST,
            amountDue: 0,
          }
        : partPaymentUpdate(invoice, amountDueCents);
    if (!change) return;

    const written = await prisma.invoice.updateMany({
      where: {
        id: invoice.id,
        ...invoiceScope(integration, xeroInvoiceId),
        status: invoice.status,
        amountPaid: invoice.amountPaid,
        amountDue: invoice.amountDue,
      },
      data: change,
    });
    if (written.count === 1) {
      console.log(
        `[Xero Webhook] payment.created → updated invoice ${invoice.id}: amountDue=${change.amountDue ?? invoice.amountDue}${change.status ? ` (${change.status})` : ""}`,
      );
      return;
    }
  }
  throw new Error(
    `Invoice balance kept changing while applying Xero payment ${paymentId}`,
  );
}
