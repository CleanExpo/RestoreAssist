import { NextRequest, NextResponse } from "next/server";
import { createHmac, timingSafeEqual } from "crypto";
import {
  isDeliveryFailureEvent,
  recordDeliveryFailure,
} from "@/lib/email/delivery-failures";
import { readEnv } from "@/lib/env";

/**
 * POST /api/webhooks/mailtrap — delivery failures for platform-sent email
 * (founder 17/12/2026, gap sweep item 10).
 *
 * Mailtrap signs the raw body with HMAC-SHA256 (hex) in the
 * `Mailtrap-Signature` header, using the webhook's signing secret, which is
 * held in MAILTRAP_WEBHOOK_SIGNING_SECRET. With no secret configured the route
 * refuses everything (503): an unsigned bounce feed would let anyone mark a
 * customer's email as failed.
 *
 * Body: JSON `{ events: [...] }` or JSON Lines (one event per line). Only
 * final failures are recorded: bounce, reject, spam, suspension. A soft bounce
 * is retried by Mailtrap, so it is acknowledged and ignored.
 */
export const runtime = "nodejs";

const MAX_EVENTS = 500;

function signatureMatches(rawBody: string, header: string | null, secret: string): boolean {
  if (!header) return false;
  const expected = createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  const given = header.trim().toLowerCase();
  if (given.length !== expected.length || !/^[0-9a-f]+$/.test(given)) return false;
  return timingSafeEqual(Buffer.from(given, "utf8"), Buffer.from(expected, "utf8"));
}

function parseEvents(rawBody: string): unknown[] {
  const trimmed = rawBody.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === "object" && Array.isArray((parsed as { events?: unknown }).events)) {
      return (parsed as { events: unknown[] }).events;
    }
    return [parsed];
  } catch {
    // JSON Lines: one event per line.
    const events: unknown[] = [];
    for (const line of trimmed.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        events.push(JSON.parse(line));
      } catch {
        // A malformed line is skipped, not fatal for the rest.
      }
    }
    return events;
  }
}

export async function POST(request: NextRequest) {
  const secret = readEnv("MAILTRAP_WEBHOOK_SIGNING_SECRET")?.trim();
  if (!secret) {
    return NextResponse.json(
      { error: "Bounce webhook is not configured" },
      { status: 503 },
    );
  }

  const rawBody = await request.text();
  if (!signatureMatches(rawBody, request.headers.get("mailtrap-signature"), secret)) {
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
  }

  const events = parseEvents(rawBody).slice(0, MAX_EVENTS);
  let reports = 0;
  let invoices = 0;
  for (const raw of events) {
    if (!raw || typeof raw !== "object") continue;
    const e = raw as Record<string, unknown>;
    if (!isDeliveryFailureEvent(e.event)) continue;
    const messageId = typeof e.message_id === "string" ? e.message_id : "";
    if (!messageId) continue;
    const reason =
      typeof e.response === "string"
        ? e.response
        : typeof e.reason === "string"
          ? e.reason
          : null;
    const ts = typeof e.timestamp === "number" ? new Date(e.timestamp * 1000) : undefined;
    try {
      const marked = await recordDeliveryFailure({
        providerMessageId: messageId,
        event: e.event,
        reason,
        occurredAt: ts && !Number.isNaN(ts.getTime()) ? ts : undefined,
      });
      reports += marked.reports;
      invoices += marked.invoices;
    } catch (err) {
      // One bad row must not make Mailtrap retry the whole batch forever.
      // No address or message body is logged.
      console.error(
        "[webhooks/mailtrap] could not record a delivery failure:",
        err instanceof Error ? err.name : "unknown",
      );
    }
  }

  return NextResponse.json({ received: events.length, reports, invoices });
}
