import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import {
  verifyXeroWebhookSignature,
  resolveXeroWebhookBinding,
  XERO_WEBHOOK_INTEGRATION_SELECT,
  MAX_XERO_WEBHOOK_TENANT_CANDIDATES,
} from "@/lib/integrations/xero/webhook-processor";
import {
  deriveExternalEventId,
  isUniqueConstraintError,
} from "@/lib/webhook-idempotency";
import { recordWebhookFailure } from "@/lib/webhook-audit";
import { apiError } from "@/lib/api-errors";
import { isWebhookEventFresh } from "@/lib/integrations/webhook-freshness";
import { OAUTH_READY_STATUSES } from "@/lib/integrations/identity";
import { credentialPresentIds } from "@/lib/services/integrations/select-oauth";

/**
 * POST /api/webhooks/xero - Receive webhook events from Xero
 *
 * Xero sends webhook notifications for:
 * - INVOICES (invoice.created, invoice.updated, invoice.paid)
 * - PAYMENTS (payment.created, payment.updated)
 * - CONTACTS (contact.created, contact.updated)
 *
 * Documentation: https://developer.xero.com/documentation/guides/webhooks/overview/
 */
export async function POST(request: NextRequest) {
  try {
    // Get webhook signature from header
    const signature = request.headers.get("x-xero-signature");

    if (!signature) {
      // Missing signature;
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Missing signature",
        status: 401,
      });
    }

    // Read raw body for signature verification
    const rawBody = await request.text();

    // Verify webhook signature
    const webhookKey = process.env.XERO_WEBHOOK_KEY;
    if (!webhookKey) {
      // XERO_WEBHOOK_KEY env var not set;
      return apiError(request, {
        code: "INTERNAL",
        message: "Webhook key not configured",
        status: 500,
        stage: "xero-webhook:config",
      });
    }

    // RA-871: Timing-safe HMAC-SHA256 verification via shared helper
    if (!verifyXeroWebhookSignature(rawBody, signature, webhookKey)) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Invalid signature",
        status: 401,
      });
    }

    // Parse webhook payload
    const payload = JSON.parse(rawBody);

    // Xero sends array of events
    const events = payload.events || [];
    if (!Array.isArray(events) || events.some(event =>
      !event || typeof event !== "object" ||
      typeof event.tenantId !== "string" || !event.tenantId.trim()
    )) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Missing or invalid tenantId",
        status: 400,
      });
    }

    // Timestamp freshness check — reject stale replays, not genuine provider
    // retries. RA-6968: this was previously 5 minutes, which silently
    // dropped Xero's OWN retries — Xero redelivers a failed/slow webhook for
    // up to ~24 hours (RA-1269's top-level-error comment below references
    // the same retry window), so a transient failure on our end within that
    // window would have its retry rejected here too, permanently losing the
    // event. Widened to 24h; the (provider, externalEventId) unique-index +
    // P2002 idempotency guard below still prevents a retry from being
    // double-processed once accepted.
    //
    // RA-6987: the age check above was one-sided — a future-dated timestamp
    // was accepted unbounded. Now shares one shape with MYOB/DR-NRPG: reject
    // events older than the 24h horizon AND events more than a small
    // clock-skew allowance in the future (see webhook-freshness.ts).
    const now = Date.now();
    for (const evt of events) {
      if (evt.eventDateUtc) {
        const eventTimeMs = new Date(evt.eventDateUtc).getTime();
        if (!isWebhookEventFresh(eventTimeMs, now)) {
          console.warn(
            `[Xero Webhook] Stale event rejected (age: ${Math.round((now - eventTimeMs) / 1000)}s)`,
          );
          return apiError(request, {
            code: "VALIDATION",
            message: "Webhook event outside freshness window",
            status: 400,
          });
        }
      }
    }

    if (events.length === 0) {
      return NextResponse.json({ success: true, processed: 0 });
    }

    // Queue webhook events for async processing
    const queuedEvents = [];
    let notSaved = 0;

    for (const event of events) {
      // Xero may send events for several organisations in one signed request.
      // Bind each event independently; unknown tenants remain acknowledged.
      // RA-8446: bind to the connection the readiness owner calls ready.
      const binding = await resolveXeroWebhookBinding(
        event.tenantId,
        tenantId =>
          prisma.integration.findMany({
            where: { provider: "XERO", tenantId, status: { in: [...OAUTH_READY_STATUSES] } },
            select: XERO_WEBHOOK_INTEGRATION_SELECT,
            take: MAX_XERO_WEBHOOK_TENANT_CANDIDATES + 1,
          }),
        ids => credentialPresentIds(prisma, ids),
      );
      if (!binding.ok) {
        // Not stored: see lib/integrations/webhook-binding.ts (RA-8446 decision).
        console.warn(`[Xero Webhook] Event not queued: ${binding.reason}${binding.reason === "NOT_READY" ? ` (${binding.detail})` : ""}`);
        continue;
      }
      const integration = binding.data;
      try {
        // Map Xero event types to our standard event types
        let eventType = event.eventType;
        // Xero names the resource in `eventCategory` (INVOICE, CONTACT, ...).
        // This read `resourceType`, which Xero never sends, so every real
        // event was stored as a bare "UPDATE" no processor branch matched and
        // only the 15-minute poll kept Xero in step. `resourceType` stays
        // as a fallback for events already stored in that shape.
        const resourceType = String(
          event.eventCategory ?? event.resourceType ?? "",
        ).toUpperCase();

        // Normalize event types
        if (resourceType === "INVOICE") {
          if (eventType === "CREATE") {
            eventType = "invoice.created";
          } else if (eventType === "UPDATE") {
            eventType = "invoice.updated";
          } else if (eventType === "DELETE") {
            eventType = "invoice.deleted";
          }
        } else if (resourceType === "PAYMENT") {
          if (eventType === "CREATE") {
            eventType = "payment.created";
          } else if (eventType === "UPDATE") {
            eventType = "payment.updated";
          } else if (eventType === "DELETE") {
            // Xero's own record of it says it was removed.
            eventType = "payment.updated";
          }
        } else if (resourceType === "CONTACT") {
          if (eventType === "CREATE") {
            eventType = "contact.created";
          } else if (eventType === "UPDATE") {
            eventType = "contact.updated";
          }
        }

        // RA-1265: atomic idempotency via (provider, externalEventId) unique
        // index + P2002. Previous findFirst-then-create was racy and lost
        // idempotency after a 1-hour window.
        try {
          const webhookEvent = await prisma.webhookEvent.create({
            data: {
              provider: "XERO",
              integrationId: integration.id,
              eventType,
              payload: event,
              signature,
              externalEventId: deriveExternalEventId(event),
              status: "PENDING",
            },
          });
          queuedEvents.push(webhookEvent.id);
        } catch (err) {
          if (isUniqueConstraintError(err)) {
            // Duplicate — already processed/queued. Skip silently.
            continue;
          }
          notSaved++;
          console.error(`[Xero Webhook] Failed to queue event:`, err);
          // Continue processing other events
        }
      } catch (error) {
        notSaved++;
        console.error(`[Xero Webhook] Failed to queue event:`, error);
        // Continue processing other events
      }
    }

    // Xero sends them all again. Those saved already are not saved twice.
    if (notSaved > 0) throw new Error(`${notSaved} Xero events could not be saved`);

    // Return 200 OK immediately (async processing will happen later)
    return NextResponse.json({
      success: true,
      processed: queuedEvents.length,
      eventIds: queuedEvents,
    });
  } catch (error) {
    // RA-1269: return 500 so Xero retries. The previous 200-on-error
    // silently dropped invoice/payment events during transient DB
    // outages, desyncing invoice state with no way to recover. Xero
    // retries up to ~5× over 24h — that window recovers most blips.
    // Only return 200 once we've persisted the event to the queue
    // (which the normal path does above).
    console.error("[Xero Webhook] Error processing webhook:", error);
    await recordWebhookFailure({
      provider: "xero",
      stage: "top-level",
      error,
      request,
    });
    return NextResponse.json(
      { success: false, error: "Internal server error" },
      { status: 500 },
    );
  }
}
