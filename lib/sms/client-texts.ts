/**
 * A technician manually texts the job's linked client. mayTextClient decides
 * before the rolling 30-minute slot is claimed, and again just before sending.
 * The 30 minutes start at the claim and restart when Twilio answers, or does not.
 * Definite failures release the claim. Uncertain sends keep it.
 * Log only masked mobiles and short error codes.
 */
import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { mayTextClient, type SuppressReason, type TextPermission } from "./text-permission";
import {
  isDefinitiveSmsFailure,
  sendResolvedSms,
  TwilioSendError,
} from "./twilio-client";

export type ClientTextKind = "ON_THE_WAY";

export type ClientTextResult =
  | { status: "SUBMITTED" }
  | { status: "ALREADY_SENT" }
  | { status: "IN_PROGRESS" }
  | { status: "UNCONFIRMED" }
  | { status: "SUPPRESSED"; reason: SuppressReason }
  | { status: "FAILED" };

const ON_THE_WAY_COOLDOWN_MS = 30 * 60 * 1000;
/** A send still "in progress" after this long is treated as uncertain, and is never started later than this. */
const STALE_SENDING_MS = 5 * 60 * 1000;
/** Twilio message statuses that mean the text did not and will not go. */
const NOT_SENT = new Set(["failed", "undelivered", "canceled"]);
/** Finished rows that hold the claim: sent, or possibly sent. A row still SENDING holds it too. */
const HOLDING = ["SUBMITTED", "SENT", "UNCERTAIN"];

/** "+61412345678" → "+614•••••678": enough to recognise, not to dial. */
export function maskMobile(e164: string): string {
  return `${e164.slice(0, 4)}${"•".repeat(Math.max(0, e164.length - 7))}${e164.slice(-3)}`;
}

function statusOfHolder(status: string): ClientTextResult {
  if (status === "SUBMITTED" || status === "SENT") return { status: "ALREADY_SENT" };
  if (status === "SENDING") return { status: "IN_PROGRESS" };
  return { status: "UNCONFIRMED" };
}

export async function sendClientText(input: {
  inspectionId: string;
  /** The signed-in user who triggered it. The job must bill to their business. */
  actorUserId: string;
  /** The caller's own reach over the job, worked out afresh after the wait for the lock: a technician reassigned while waiting sends nothing. */
  scope: () => Promise<Prisma.InspectionWhereInput | null>;
  kind: ClientTextKind;
  now?: Date;
}): Promise<ClientTextResult> {
  const clock = () => input.now ?? new Date();
  const now = clock();
  const eventType = `SMS_${input.kind}`;
  let dispatched = false;
  try {
    const ask = () =>
      mayTextClient({ inspectionId: input.inspectionId, actorUserId: input.actorUserId, scope: input.scope });
    const before = await ask();
    if (!before.ok) {
      await prisma.clientCommsLog.create({
        data: {
          inspectionId: input.inspectionId,
          channel: "SMS",
          recipientClientId: before.clientId,
          eventType,
          recipient: before.mobile ? maskMobile(before.mobile) : "(none)",
          status: "SUPPRESSED",
          suppressionReason: before.reason,
          templateKey: eventType,
          idempotencyKey: `sms:${input.kind}:${input.inspectionId}:suppressed:${before.reason}:${now.getTime()}:${randomUUID()}`,
        },
        select: { id: true },
      });
      return { status: "SUPPRESSED", reason: before.reason };
    }

    // Claim under a per-job lock: a second request waits, then sees the claim.
    const claimed = await prisma.$transaction(async (tx) => {
      // $executeRaw: pg_advisory_xact_lock returns void, which $queryRaw cannot read.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`client-sms:${input.inspectionId}:${input.kind}`}))`;
      // Read the clock once the lock is held, not at the tap.
      const claimedAt = clock();
      const claimKey = `sms:on-the-way:${input.inspectionId}:${claimedAt.getTime()}`;

      const holder = await tx.clientCommsLog.findFirst({
        where: {
          inspectionId: input.inspectionId,
          eventType,
          OR: [
            { status: { in: HOLDING }, createdAt: { gt: new Date(claimedAt.getTime() - ON_THE_WAY_COOLDOWN_MS) } },
            // Its text may have gone up to STALE_SENDING_MS after the claim.
            {
              status: "SENDING",
              createdAt: { gt: new Date(claimedAt.getTime() - ON_THE_WAY_COOLDOWN_MS - STALE_SENDING_MS) },
            },
          ],
        },
        orderBy: { createdAt: "desc" },
        select: { id: true, status: true, createdAt: true },
      });
      // A send that never finished (the server stopped mid-send) is not left
      // "in progress" for ever: it becomes uncertain. It still blocks a resend,
      // because the text may have gone.
      if (holder?.status === "SENDING" && holder.createdAt.getTime() < claimedAt.getTime() - STALE_SENDING_MS) {
        await tx.clientCommsLog.update({
          where: { id: holder.id },
          data: {
            status: "UNCERTAIN",
            suppressionReason: "no_reply",
            // The latest it can have gone, so its 30 minutes are never short.
            createdAt: new Date(holder.createdAt.getTime() + STALE_SENDING_MS),
          },
        });
        return { held: { status: "UNCONFIRMED" } } as const;
      }
      if (holder) {
        return { held: statusOfHolder(holder.status) };
      }
      const row = await tx.clientCommsLog.create({
        data: {
          inspectionId: input.inspectionId,
          channel: "SMS",
          recipientClientId: before.clientId,
          eventType,
          recipient: maskMobile(before.mobile),
          status: "SENDING",
          templateKey: eventType,
          idempotencyKey: claimKey,
          createdAt: claimedAt,
        },
        select: { id: true },
      });
      return { id: row.id, claimKey, claimedAt } as const;
    });
    if (claimed.held !== undefined) return claimed.held;

    // Nothing has gone yet. A refusal from here turns the claim into the record of
    // why, which also frees the job for another try.
    const release = async (status: "SUPPRESSED" | "FAILED", reason: string) => {
      await prisma.clientCommsLog.update({
        where: { id: claimed.id },
        data: { status, suppressionReason: reason },
      });
    };
    let latest: TextPermission;
    try {
      // Asked again in full after the wait for the lock, as the last thing
      // before the text goes. A change saved after that came after the text,
      // which cannot be recalled once handed to Twilio.
      latest = await ask();
    } catch (err) {
      await release("FAILED", "check_unreadable");
      throw err;
    }
    const refuse = async (reason: SuppressReason): Promise<ClientTextResult> => {
      await release("SUPPRESSED", reason);
      return { status: "SUPPRESSED", reason };
    };
    if (!latest.ok) return await refuse(latest.reason);
    // Another client or number, even a permitted one, is not who this claim logged.
    if (latest.clientId !== before.clientId || latest.mobile !== before.mobile) return await refuse("ACCESS_CHANGED");

    // After a long stall another request may already have texted. Only the clock
    // is read here: a write would leave room for consent to change unseen.
    if (clock().getTime() - claimed.claimedAt.getTime() >= STALE_SENDING_MS) {
      await release("FAILED", "claim_expired");
      return { status: "FAILED" };
    }

    let sent;
    try {
      dispatched = true;
      sent = await sendResolvedSms(latest.twilio, {
        to: latest.mobile,
        body: `${latest.business}: your technician is on the way to your property now.`,
      });
    } catch (err) {
      const code =
        err instanceof TwilioSendError ? `twilio_${err.code ?? err.status ?? "refused"}` : "no_reply";
      if (isDefinitiveSmsFailure(err)) {
        // Twilio did not take it: release the claim so a retry can send.
        await prisma.clientCommsLog.update({
          where: { id: claimed.id },
          data: { status: "FAILED", suppressionReason: code, idempotencyKey: `${claimed.claimKey}:failed:${claimed.id}` },
        });
        return { status: "FAILED" };
      }
      // It may have gone: keep the claim so nothing sends it twice.
      await prisma.clientCommsLog.update({
        where: { id: claimed.id },
        data: { status: "UNCERTAIN", suppressionReason: code, createdAt: clock() },
      });
      return { status: "UNCONFIRMED" };
    }
    if (NOT_SENT.has(sent.status)) {
      // Twilio answered with a message it has already given up on.
      await prisma.clientCommsLog.update({
        where: { id: claimed.id },
        data: { status: "FAILED", suppressionReason: `twilio_${sent.status}`, providerMessageId: sent.sid },
      });
      return { status: "FAILED" };
    }
    await prisma.clientCommsLog.update({
      where: { id: claimed.id },
      data: { status: "SUBMITTED", providerMessageId: sent.sid, createdAt: clock() },
    });
    return { status: "SUBMITTED" };
  } catch (err) {
    console.error("[client-text] failed:", err instanceof Error ? err.name : "error");
    return { status: dispatched ? "UNCONFIRMED" : "FAILED" };
  }
}
