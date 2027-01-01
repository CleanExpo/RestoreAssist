/**
 * RA-871: Xero Webhook Processor
 *
 * Processes PENDING WebhookEvent rows written by /api/webhooks/xero.
 * Handles three event types that require local state changes:
 *   - invoice.updated  → re-queue the invoice for sync (picks up Xero edits)
 *   - invoice.paid     → mark local invoice as PAID
 *   - payment.created  → mark local invoice as PAID via payment reference
 *   - payment.updated  → the same, or tell the business when it was removed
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
import { closeStaleCheckouts } from "@/lib/invoices/checkout-session";
import { raiseAccountingPayment } from "@/lib/invoices/payment-alerts";
import { prisma } from "@/lib/prisma";
import {
  OWNER_NO_INTEGRATION_ACCESS_MESSAGE,
  ownerMayDispatchIntegrationWork,
} from "@/lib/integrations/subscription-guard";
import { queueInvoiceSync } from "@/lib/integrations/sync-queue";
import { getValidXeroAccessToken } from "@/lib/services/xero/credentials";
import {
  parseXeroDate,
  readXeroInvoiceRecord,
  xeroDollarsToCents,
} from "@/lib/integrations/xero/invoice-balance";
import {
  applyExternalBalance,
  ExternalRecordBehindError,
  type ExternalBalance,
} from "@/lib/invoices/external-payment";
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

/**
 * Our invoice for one in Xero, with the scope every later write repeats. One
 * synced to another system since keeps Xero's id in its history, and money for
 * that copy is still for it. Xero's ids are GUIDs, so no other company has it.
 */
async function findLinkedInvoice(integration: XeroWebhookIntegration, xeroInvoiceId: string) {
  const owner = { userId: integration.userId, workspaceId: integration.workspaceId };
  const scope = invoiceScope(integration, xeroInvoiceId);
  const select = { id: true, status: true } as const;
  const linked = await prisma.invoice.findFirst({ where: scope, select });
  if (linked) return { ...linked, scope };

  const before = await prisma.invoiceAuditLog.findFirst({
    where: {
      action: { in: ["sync_completed", "sync_failed"] },
      invoice: owner,
      metadata: { path: ["externalInvoiceId"], equals: xeroInvoiceId },
    },
    select: { invoice: { select } },
    orderBy: { createdAt: "desc" },
  });
  if (before?.invoice) return { ...before.invoice, scope: owner };

  // Xero can tell us before the sync that made it has saved its id here.
  const sending = await prisma.invoice.findFirst({
    where: {
      ...owner,
      externalSyncStatus: "PENDING",
      updatedAt: { gt: new Date(Date.now() - SYNCING_MS) },
    },
    select: { id: true },
  });
  if (sending) throw new LinkOnItsWayError();
  return null;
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
        await handleInvoiceUpdated(payload, integration);
      } else if (isOneOf(XERO_DRAIN_INVOICE_PAID_TYPES, eventType)) {
        await handleInvoicePaid(payload, integration, event.id);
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

function eventDate(payload: XeroWebhookPayload): Date {
  return parseXeroDate(payload.eventDateUtc) ?? new Date();
}

/**
 * Handle invoice.paid / payment.created events.
 * Records the payment and marks the local invoice PAID once nothing is owing.
 */
async function handleInvoicePaid(
  payload: XeroWebhookPayload,
  integration: XeroWebhookIntegration,
  webhookEventId: string,
): Promise<void> {
  // RA-1277: payment.created events ALWAYS have a resourceId (it's the
  // PaymentID, not the InvoiceID). The old gate `if (!resourceId)` never
  // fired, so every payment.created event was mistakenly treated as
  // invoice.paid and tried to match a local invoice on PaymentID ==
  // externalInvoiceId — which silently no-op'd (no match) or, worse,
  // matched the wrong invoice. Dispatch by resourceType instead.
  if ((payload.eventCategory ?? payload.resourceType) === "PAYMENT") {
    await handlePaymentCreated(payload, integration, webhookEventId);
    return;
  }

  const xeroInvoiceId = payload.resourceId;
  if (!xeroInvoiceId) {
    throw new Error("invoice.paid event missing resourceId (Xero InvoiceID)");
  }

  const invoice = await findLinkedInvoice(integration, xeroInvoiceId);

  if (!invoice) {
    console.warn(
      `[Xero Webhook] invoice.paid for unknown Xero ID ${xeroInvoiceId} — skipping`,
    );
    return;
  }

  if (invoice.status === "PAID") {
    // Already marked paid — idempotent skip. The run that marked it may have
    // stopped before it closed the payment page.
    await closeStaleCheckouts(invoice.id);
    return;
  }

  // The event carries no figures. Xero's own record says how much was money and
  // how much was credit; without it nothing is settled (the event fails).
  const outcome = await applyXeroInvoice({
    getFromXero: await xeroReader(integration, `invoice ${xeroInvoiceId}`),
    scope: invoice.scope,
    invoiceId: invoice.id,
    xeroInvoiceId,
    webhookEventId,
    paidAt: eventDate(payload),
  });

  console.log(`[Xero Webhook] invoice.paid → invoice ${invoice.id}: ${outcome}`);
}

type XeroReader = (path: string) => Promise<any>;

/** Reads this connection's Xero organisation. Throws, so the event is FAILED. */
async function xeroReader(
  integration: XeroWebhookIntegration,
  subject: string,
): Promise<XeroReader> {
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
      throw new Error(`Xero API error ${res.status} for ${subject}`);
    }
    return res.json();
  };
}

/** Read the invoice's own record in Xero and hand it to the owner. */
async function applyXeroInvoice(input: {
  getFromXero: XeroReader;
  scope: Parameters<typeof applyExternalBalance>[0]["invoiceScope"];
  invoiceId: string;
  xeroInvoiceId: string;
  webhookEventId: string;
  paidAt: Date;
  payment?: ExternalBalance["payment"];
}) {
  const { xeroInvoiceId } = input;
  const apply = async () => {
    const { voided, ...record } = readXeroInvoiceRecord(
      await input.getFromXero(`Invoices/${xeroInvoiceId}`),
      xeroInvoiceId,
    );
    if (voided) return "unchanged" as const;
    return await applyExternalBalance({
      invoiceId: input.invoiceId,
      invoiceScope: input.scope,
      provider: "XERO",
      externalInvoiceId: xeroInvoiceId,
      webhookEventId: input.webhookEventId,
      balance: { ...record, paidAt: input.paidAt, payment: input.payment },
    });
  };
  try {
    return await apply();
  } catch (error) {
    // Another run recorded a payment while this answer was in flight.
    if (!(error instanceof ExternalRecordBehindError)) throw error;
    try {
      return await apply();
    } catch (again) {
      if (!(again instanceof ExternalRecordBehindError)) throw again;
      // Still not listed, so it was removed there.
      await raiseAccountingPayment(input.invoiceId, {
        system: "Xero",
        key: again.payment.id,
        amountCents: again.payment.amountCents,
        why: "was removed",
        kind: "changed",
      });
      return "held" as const;
    }
  }
}

/**
 * payment.created and payment.updated events carry a PaymentID rather than an InvoiceID.
 * Calls the Xero Payments endpoint to resolve the InvoiceID, then records the
 * payment. The invoice is PAID once nothing is owing.
 */
async function handlePaymentCreated(
  payload: XeroWebhookPayload,
  integration: XeroWebhookIntegration,
  webhookEventId: string,
): Promise<void> {
  const paymentId = payload.resourceId;
  if (!paymentId) {
    throw new Error(
      "payment.created event missing resourceId (Xero PaymentID)",
    );
  }

  const getFromXero = await xeroReader(integration, `payment ${paymentId}`);

  // Resolve PaymentID → InvoiceID via Xero Payments API
  const data = await getFromXero(`Payments/${paymentId}`);
  const xeroPayment = data?.Payments?.[0];
  const xeroInvoiceId: string | undefined = xeroPayment?.Invoice?.InvoiceID;

  if (!xeroInvoiceId) {
    console.warn(
      `[Xero Webhook] payment.created — no InvoiceID on payment ${paymentId}; may be a non-invoice payment`,
    );
    return;
  }

  const invoice = await findLinkedInvoice(integration, xeroInvoiceId);
  if (!invoice) return;

  const removed = xeroPayment.Status === "DELETED";
  const amountCents = xeroDollarsToCents(xeroPayment.Amount);
  const held = await prisma.invoicePayment.findFirst({
    where: { invoiceId: invoice.id, externalProvider: "XERO", externalPaymentId: paymentId },
    select: { amount: true },
  });
  if (held && (removed || (amountCents !== null && amountCents !== held.amount))) {
    await raiseAccountingPayment(invoice.id, {
      system: "Xero",
      // Each new amount is another thing to look at.
      key: removed ? paymentId : `${paymentId}:${amountCents}`,
      amountCents: held.amount,
      why: removed ? "was removed" : `is now $${(amountCents! / 100).toFixed(2)}`,
      kind: "changed",
    });
  }
  if (held || removed) {
    await closeStaleCheckouts(invoice.id); // As in handleInvoicePaid.
    return;
  }

  if (amountCents === null) {
    throw new Error(`Xero payment ${paymentId} has no amount`);
  }

  // RA-855: Xero's balance is the source of truth, so ask for the invoice
  // itself: the invoice inside a payment lacks its credits and other payments.
  const outcome = await applyXeroInvoice({
    getFromXero,
    scope: invoice.scope,
    invoiceId: invoice.id,
    xeroInvoiceId,
    webhookEventId,
    paidAt: parseXeroDate(xeroPayment.Date) ?? eventDate(payload),
    payment: {
      externalPaymentId: paymentId,
      amountCents,
      reference:
        typeof xeroPayment.Reference === "string"
          ? xeroPayment.Reference
          : null,
    },
  });

  console.log(
    `[Xero Webhook] payment.created → invoice ${invoice.id}: ${outcome}`,
  );
}
