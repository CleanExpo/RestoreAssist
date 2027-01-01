/**
 * POST /api/webhooks/dr-nrpg
 *
 * Inbound webhook handler for DR-NRPG job dispatch events.
 * DR-NRPG sends events when jobs are dispatched to a RestoreAssist technician.
 *
 * SECURITY: All requests are verified via HMAC-SHA256 signature.
 *   Header: X-DRNRPG-Signature: sha256=<hex-digest>
 *   Signed over: raw request body using webhookSecret from DrNrpgIntegration.
 *
 * EXPECTED PAYLOAD (DR-NRPG API contract — confirm with DR-NRPG team):
 * {
 *   event: "job.dispatched" | "job.updated" | "job.completed" | "job.cancelled"
 *   jobId: string              // DR-NRPG internal job ID (stable UUID)
 *   claimNumber: string        // Insurer claim number
 *   insurer?: string           // Insurer name (e.g. "Suncorp", "IAG")
 *   policyHolder?: string      // Policyholder name
 *   propertyAddress?: string   // Full property address
 *   lossType?: string          // "water" | "fire" | "mould" | "storm" | "biohazard"
 *   status?: string            // Current job status in DR-NRPG
 *   timestamp: string          // ISO 8601 event timestamp
 *   metadata?: Record<string, unknown>
 * }
 *
 * RESPONSE: Always 200 immediately. Processing is synchronous but fast.
 *   Returns: { received: true, eventType: string, jobSyncId: string }
 *
 * All events are logged to DrNrpgWebhookLog for audit trail.
 */

import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { createHmac, timingSafeEqual, randomBytes } from "crypto";
import { prisma } from "@/lib/prisma";
import { recordWebhookFailure } from "@/lib/webhook-audit";
import { mapPayloadToInspection } from "@/lib/dr-nrpg/inbound-mapper";
import { apiError } from "@/lib/api-errors";
import { decrypt } from "@/lib/credential-vault";
import { isEncryptedToken } from "@/lib/auth/account-tokens";
import { isWebhookEventFresh } from "@/lib/integrations/webhook-freshness";
import { isUniqueConstraintError } from "@/lib/webhook-idempotency";

const MAX_ACTIVE_DRNRPG_INTEGRATIONS = 100;

// Replay-freshness window. The HMAC signature covers the raw body, which
// includes `timestamp`, so a captured request cannot have its timestamp
// forged forward. RA-6985: this was previously 5 minutes, which rejected
// DR-NRPG's OWN retries — a retry redelivers the identical signed body
// (same timestamp), so a redelivery landing more than 5 minutes after the
// event was 401'd forever, permanently dropping the event after a transient
// failure on our end. Widened to the provider retry horizon (24h), matching
// the merged MYOB/Xero fixes (RA-6973/RA-6968). The lastEventAt/lastEventType
// idempotency guard + DrNrpgWebhookLog audit below remain the actual replay
// protections once an event is accepted.
//
// RA-6987: that 24h widening was applied symmetrically (`Math.abs`), so a
// future-dated event was accepted up to +24h ahead — writing a future
// `lastEventAt` that then deduped every genuine older event as a stale
// replay until wall-clock caught up. Now shares one shape with MYOB/Xero:
// reject events older than the 24h horizon AND events more than a small
// clock-skew allowance in the future (see webhook-freshness.ts).

// ============================================================
// HMAC-SHA256 signature verification
// ============================================================

function verifySignature(
  body: string,
  signature: string,
  secret: string,
): boolean {
  try {
    // Expected format: "sha256=<hex-digest>"
    const [prefix, digest] = signature.split("=");
    if (prefix !== "sha256" || !digest) return false;

    const expected = createHmac("sha256", secret)
      .update(body, "utf8")
      .digest("hex");
    const expectedBuffer = Buffer.from(expected, "hex");
    const receivedBuffer = Buffer.from(digest, "hex");

    if (expectedBuffer.length !== receivedBuffer.length) return false;
    return timingSafeEqual(expectedBuffer, receivedBuffer);
  } catch {
    return false;
  }
}

// ============================================================
// Event payload types
// ============================================================

type DrNrpgEventType =
  | "job.dispatched"
  | "job.updated"
  | "job.completed"
  | "job.cancelled";

interface DrNrpgWebhookPayload {
  event: DrNrpgEventType;
  jobId: string;
  claimNumber: string;
  insurer?: string;
  policyHolder?: string;
  propertyAddress?: string;
  lossType?: string;
  status?: string;
  timestamp: string;
  metadata?: Record<string, unknown>;
}

// Map DR-NRPG event type → DrNrpgJobSync status
function mapEventToStatus(
  event: DrNrpgEventType,
  payload: DrNrpgWebhookPayload,
): string {
  switch (event) {
    case "job.dispatched":
      return "dispatched";
    case "job.updated":
      return payload.status ?? "in_progress";
    case "job.completed":
      return "completed";
    case "job.cancelled":
      return "cancelled";
    default:
      return "unknown";
  }
}

// ============================================================
// Saving an event (RA-9286)
// ============================================================

/**
 * What may be logged about a failure. Prisma can put the rejected values
 * (address, policy holder, claim number) in the error message, so only the
 * error's name and code are kept.
 */
function describeError(err: unknown): string {
  const name = err instanceof Error ? err.name : "UnknownError";
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" ? `${name} ${code}` : name;
}

/** The unique marker says this event was already saved. */
class AlreadySavedError extends Error {
  constructor(readonly jobSyncId: string | null) {
    super("event already saved");
  }
}

/** Only the inspection failed; the job itself can still be saved. */
class InspectionFailedError extends Error {
  constructor(readonly reason: string) {
    super("inspection failed");
  }
}

/**
 * Saves the marker, the job and its inspection together or not at all, so a
 * process stopped at any point leaves nothing behind and the sender's retry
 * starts clean. The lock takes events for one job one at a time, so the
 * staleness check still holds when the job row is written.
 */
async function saveEvent(opts: {
  integrationId: string;
  payload: DrNrpgWebhookPayload;
  withInspection: boolean;
}): Promise<{ jobSyncId: string; duplicate: boolean }> {
  const { integrationId, payload, withInspection } = opts;
  const { event, jobId } = payload;
  const eventTime = new Date(payload.timestamp);
  const eventTimeMs = eventTime.getTime();
  const jobKey = {
    integrationId_drNrpgJobId: { integrationId, drNrpgJobId: jobId },
  };

  return prisma.$transaction(
    async (transaction) => {
      const tx = transaction as any;
      const lockKey = `dr-nrpg:${integrationId}:${jobId}`;
      await tx.$executeRaw(
        Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`,
      );

      // ── Idempotency / replay check ──
      // The (integrationId, drNrpgJobId) row records the last processed event's
      // timestamp in `lastEventAt`. DR-NRPG retries redeliver an identical
      // signed body — same timestamp — so an event whose timestamp is strictly
      // older than the last one we recorded is a stale, out-of-order
      // redelivery: an idempotent no-op. An event at the SAME instant is only a
      // replay if it is also the SAME event type — two distinct events (e.g.
      // job.updated then job.completed) can legitimately land in the same
      // second and must not be dropped. `lastEventType` is the tiebreaker;
      // legacy rows that predate it fall back to equal-timestamp-is-a-replay.
      const existing = await tx.drNrpgJobSync.findUnique({
        where: jobKey,
        select: {
          id: true,
          lastEventAt: true,
          lastEventType: true,
          inspectionId: true,
          status: true,
        },
      });
      const lastEventAtMs = existing?.lastEventAt
        ? new Date(existing.lastEventAt).getTime()
        : null;
      const isOlder = lastEventAtMs !== null && eventTimeMs < lastEventAtMs;
      const isReplay =
        eventTimeMs === lastEventAtMs &&
        (!existing.lastEventType || existing.lastEventType === event);

      // A dispatch whose first delivery was cut short can be retried after a
      // newer event has saved the job. The contractor only sees a job through
      // its inspection, so the late dispatch still opens one; it does not touch
      // the job's newer details.
      const fillsMissingInspection =
        isOlder &&
        event === "job.dispatched" &&
        !!payload.propertyAddress &&
        !existing.inspectionId &&
        existing.status !== "cancelled" &&
        existing.status !== "completed";

      if (isReplay || (isOlder && !fillsMissingInspection)) {
        return { jobSyncId: existing.id, duplicate: true };
      }

      // ── RA-6988: DB unique marker ──
      // One row per (integrationId, drNrpgJobId, eventTimestamp, eventType).
      // The check above only remembers the LAST event; this also catches the
      // replay of an earlier one of two same-second events.
      try {
        await tx.drNrpgWebhookEvent.create({
          data: {
            integrationId,
            drNrpgJobId: jobId,
            eventTimestamp: eventTime,
            eventType: event,
          },
        });
      } catch (err) {
        if (!isUniqueConstraintError(err)) throw err;
        throw new AlreadySavedError(existing?.id ?? null);
      }

      // ── Upsert DrNrpgJobSync (tenant-scoped compound key) ──
      const newStatus = mapEventToStatus(event, payload);
      const jobSync: { id: string; inspectionId?: string | null } =
        fillsMissingInspection
          ? existing
          : await tx.drNrpgJobSync.upsert({
              where: jobKey,
              create: {
                integrationId,
                drNrpgJobId: jobId,
                claimNumber: payload.claimNumber,
                insurer: payload.insurer ?? null,
                policyHolder: payload.policyHolder ?? null,
                propertyAddress: payload.propertyAddress ?? null,
                lossType: payload.lossType ?? null,
                status: newStatus,
                lastEventAt: eventTime,
                lastEventType: event,
              },
              update: {
                // Merge in any new fields that arrived (address, insurer can update)
                insurer: payload.insurer ?? undefined,
                policyHolder: payload.policyHolder ?? undefined,
                propertyAddress: payload.propertyAddress ?? undefined,
                lossType: payload.lossType ?? undefined,
                status: newStatus,
                lastEventAt: eventTime,
                lastEventType: event,
                updatedAt: new Date(),
              },
              select: { id: true, inspectionId: true },
            });

      // ── Auto-create Inspection for new dispatched jobs ──
      // Only for job.dispatched and only if an inspection doesn't already exist
      if (
        withInspection &&
        event === "job.dispatched" &&
        payload.propertyAddress &&
        !jobSync.inspectionId
      ) {
        try {
          await createInspection(tx, integrationId, jobSync.id, payload);
        } catch (err) {
          throw new InspectionFailedError(describeError(err));
        }
      }

      return { jobSyncId: jobSync.id, duplicate: false };
    },
    { maxWait: 5_000, timeout: 15_000 },
  );
}

async function createInspection(
  tx: any,
  integrationId: string,
  jobSyncId: string,
  payload: DrNrpgWebhookPayload,
): Promise<void> {
  // Find the user for this integration to create the inspection under
  const integration = await tx.drNrpgIntegration.findUnique({
    where: { id: integrationId },
    select: { userId: true },
  });
  if (!integration?.userId) return;

  const mapped = mapPayloadToInspection({
    payload,
    randomHex: randomBytes(2).toString("hex"),
  });
  if (!mapped) return;

  if (mapped.needsPostcodeReview) {
    // Address had no extractable AU postcode — propertyPostcode fell back to
    // the sentinel "0000", which detectJurisdiction reads as NSW. Flag for
    // operator correction; do NOT guess the postcode.
    console.warn(
      "[dr-nrpg webhook] Inspection has sentinel postcode (needs review):",
      { jobId: payload.jobId, inspectionNumber: mapped.inspectionNumber },
    );
  }
  const inspection = await tx.inspection.create({
    data: {
      userId: integration.userId,
      inspectionNumber: mapped.inspectionNumber,
      propertyAddress: mapped.propertyAddress,
      propertyPostcode: mapped.propertyPostcode,
      inspectionDate: mapped.inspectionDate,
      status: mapped.status,
      source: mapped.source,
      claimType: mapped.claimType ?? undefined,
      // claimNumber, insurer, policyHolder live on DrNrpgJobSync — not duplicated here
    },
    select: { id: true },
  });

  // Link inspection to job sync
  await tx.drNrpgJobSync.update({
    where: { id: jobSyncId },
    data: { inspectionId: inspection.id },
  });
}

// ============================================================
// Route handler
// ============================================================

// POST handler — Next.js 15 App Router (no auth — verified by HMAC)
export async function POST(request: NextRequest) {
  // Read raw body for HMAC verification (must happen before any parsing)
  const rawBody = await request.text();
  const signature = request.headers.get("x-drnrpg-signature") ?? "";

  // ── Find the active integration by looking for any active DrNrpgIntegration ──
  // DR-NRPG sends to a single endpoint per RestoreAssist instance.
  // We resolve which user/integration this belongs to via the signature check.
  const integrations = await (prisma as any).drNrpgIntegration.findMany({
    where: { isActive: true },
    select: { id: true, webhookSecret: true },
    orderBy: { createdAt: "asc" },
    take: MAX_ACTIVE_DRNRPG_INTEGRATIONS,
  });

  if (integrations.length === 0) {
    // No active integration — return 200 to prevent DR-NRPG retry storms
    console.warn(
      "[dr-nrpg webhook] No active DrNrpgIntegration found — ignoring event",
    );
    return NextResponse.json(
      { received: true, note: "No active integration" },
      { status: 200 },
    );
  }

  // Try each integration's webhookSecret until we find the matching one.
  // Secrets are encrypted at rest (AES-256-GCM credential vault); decrypt
  // before HMAC verification. Legacy plaintext rows (pre-backfill) aren't in
  // cipher shape, so verify against them unchanged until the backfill runs.
  // RA-8075: a row that cannot be decrypted (vault key changed, or the row is
  // corrupt) is treated as no-match and logged by id only, never by value —
  // otherwise the throw would 500 every event for every integration after it.
  const matchedIntegration = integrations.find((i: any) => {
    let secret: string;
    try {
      secret = isEncryptedToken(i.webhookSecret)
        ? decrypt(i.webhookSecret)
        : i.webhookSecret;
    } catch {
      console.error(
        "[dr-nrpg webhook] webhookSecret could not be decrypted — skipping integration",
        { integrationId: i.id },
      );
      return false;
    }
    return verifySignature(rawBody, signature, secret);
  });

  if (!matchedIntegration) {
    console.error(
      "[dr-nrpg webhook] Signature verification failed — rejecting",
    );
    return apiError(request, {
      code: "UNAUTHORIZED",
      message: "Invalid signature",
      status: 401,
    });
  }

  // ── Parse payload ──
  let payload: DrNrpgWebhookPayload;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    console.error("[dr-nrpg webhook] Invalid JSON body");
    return apiError(request, {
      code: "VALIDATION",
      message: "Invalid JSON",
      status: 400,
    });
  }

  const { event, jobId, claimNumber } = payload;

  if (!event || !jobId || !claimNumber) {
    console.error("[dr-nrpg webhook] Missing required fields:", {
      event,
      jobId,
      hasClaimNumber: Boolean(claimNumber),
    });
    return apiError(request, {
      code: "VALIDATION",
      message: "event, jobId, and claimNumber are required",
      status: 400,
    });
  }

  // ── Replay-freshness check ──
  // `timestamp` is inside the HMAC-signed body, so it is tamper-evident.
  // Reject stale (replayed) events outside the tolerance window.
  const eventTimeMs = Date.parse(payload.timestamp);
  if (Number.isNaN(eventTimeMs)) {
    console.error("[dr-nrpg webhook] Missing or invalid timestamp");
    return apiError(request, {
      code: "VALIDATION",
      message: "Valid timestamp is required",
      status: 400,
    });
  }
  if (!isWebhookEventFresh(eventTimeMs)) {
    console.error("[dr-nrpg webhook] Stale event rejected (replay window):", {
      jobId,
      timestamp: payload.timestamp,
    });
    return apiError(request, {
      code: "UNAUTHORIZED",
      message: "Event timestamp outside allowed window",
      status: 401,
    });
  }

  // ── Save the event ──
  let saved: { jobSyncId: string | null; duplicate: boolean };
  const input = { integrationId: matchedIntegration.id as string, payload };
  try {
    try {
      saved = await saveEvent({ ...input, withInspection: true });
    } catch (err) {
      if (!(err instanceof InspectionFailedError)) throw err;
      // Non-fatal — inspection auto-creation is best-effort. The whole save
      // was undone, so save the job again without it.
      console.warn(
        "[dr-nrpg webhook] Auto-inspection creation failed (non-fatal):",
        { jobId, reason: err.reason },
      );
      saved = await saveEvent({ ...input, withInspection: false });
    }
  } catch (err) {
    if (err instanceof AlreadySavedError) {
      saved = { jobSyncId: err.jobSyncId, duplicate: true };
    } else {
      const reason = describeError(err);
      console.error("[dr-nrpg webhook] Saving the event failed:", {
        jobId,
        reason,
      });
      await recordWebhookFailure({
        provider: "dr-nrpg",
        externalEventId: jobId,
        stage: "jobsync-upsert",
        error: new Error(reason),
        request,
        details: { event },
      });

      // Nothing was saved. Return 500 so DR-NRPG retries.
      return NextResponse.json({ error: "Failed to sync job" }, { status: 500 });
    }
  }

  const { jobSyncId, duplicate } = saved;
  if (duplicate) {
    console.warn(
      "[dr-nrpg webhook] Duplicate/stale event ignored (idempotency):",
      { jobId, timestamp: payload.timestamp },
    );
  }

  // ── Log to DrNrpgWebhookLog ──
  // RA-6974: a deduplicated delivery is logged too, or there is no record that
  // DR-NRPG ever redelivered the event.
  if (jobSyncId) {
    await (prisma as any).drNrpgWebhookLog
      .create({
        data: {
          jobSyncId,
          direction: "inbound",
          eventType: event,
          payload: payload as unknown as Record<string, unknown>,
          responseStatus: 200,
          responseBody: duplicate ? "duplicate_ignored" : "received",
          deliveredAt: new Date(),
        },
      })
      .catch((e: unknown) =>
        console.warn("[dr-nrpg webhook] Log write failed:", {
          jobId,
          reason: describeError(e),
        }),
      );
  }

  if (duplicate) {
    return NextResponse.json({
      received: true,
      eventType: event,
      jobSyncId,
      status: "duplicate_ignored",
      deduplicated: true,
    });
  }

  // ── Update integration lastSyncAt ──
  await (prisma as any).drNrpgIntegration
    .update({
      where: { id: matchedIntegration.id },
      data: { lastSyncAt: new Date() },
    })
    .catch(() => null);

  return NextResponse.json({
    received: true,
    eventType: event,
    jobSyncId,
    status: mapEventToStatus(event, payload),
  });
}

// DR-NRPG may send GET to verify the endpoint during setup
export async function GET() {
  return NextResponse.json({
    endpoint: "DR-NRPG webhook receiver",
    version: "1.0",
    events: ["job.dispatched", "job.updated", "job.completed", "job.cancelled"],
    signatureHeader: "X-DRNRPG-Signature",
    signatureFormat: "sha256=<hex-digest>",
  });
}
