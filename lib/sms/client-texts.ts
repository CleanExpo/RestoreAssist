/**
 * A technician manually texts the job's linked client. Check consent and
 * claim the rolling 30-minute slot under the same per-job lock.
 * Definite failures release the claim. Uncertain sends keep it.
 * Log only masked mobiles and short error codes.
 */
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getResourceTenant, resourceBillsToCaller } from "@/lib/organization-credits";
import {
  isDefinitiveSmsFailure,
  resolveJobTwilio,
  sendResolvedSms,
  TwilioSendError,
} from "./twilio-client";

export type ClientTextKind = "ON_THE_WAY";

export type SuppressReason =
  | "UPDATES_OFF"
  | "CLIENT_OPTED_OUT"
  | "NO_MOBILE"
  | "NUMBER_CHANGED"
  | "NOT_THIS_BUSINESS"
  | "ACCESS_CHANGED"
  | "BUSINESS_UNCLEAR"
  | "CLIENT_NOT_OURS"
  | "PLAN_INACTIVE"
  | "ADDON_INACTIVE"
  | "NOT_CONNECTED";

export type ClientTextResult =
  | { status: "SUBMITTED" }
  | { status: "ALREADY_SENT" }
  | { status: "IN_PROGRESS" }
  | { status: "UNCONFIRMED" }
  | { status: "SUPPRESSED"; reason: SuppressReason }
  | { status: "FAILED" };

/** Plain words for the person who pressed the button. */
export const SUPPRESS_MESSAGE: Record<SuppressReason, string> = {
  UPDATES_OFF: "Texts are off for this job. Turn on \"Text the client too\" on the job page.",
  CLIENT_OPTED_OUT: "This client asked not to receive updates.",
  NO_MOBILE: "There's no mobile number for the client on this job.",
  NUMBER_CHANGED: "The client's mobile changed since texts were turned on. Turn texts off and on again to confirm the new number.",
  NOT_THIS_BUSINESS: "This job belongs to another business, so it can't be texted from here.",
  ACCESS_CHANGED: "This job was changed or reassigned just now, so no text was sent. Refresh the page.",
  BUSINESS_UNCLEAR: "We couldn't tell which business this job belongs to, so no text was sent. Check the job's business in Settings.",
  CLIENT_NOT_OURS: "The client on this job belongs to another business, so they can't be texted from here.",
  PLAN_INACTIVE: "Texts need a current RestoreAssist plan. Ask the business owner to check billing.",
  ADDON_INACTIVE: "Texts need the Voice + Phone + SMS add-on.",
  NOT_CONNECTED: "Connect your Twilio account in Settings → AI Providers and click 'Check account' before texts can be sent.",
};

const ON_THE_WAY_COOLDOWN_MS = 30 * 60 * 1000;
/** A send still "in progress" after this long is treated as uncertain. */
const STALE_SENDING_MS = 5 * 60 * 1000;
/** Rows that hold the claim: sent, being sent, or possibly sent. */
/** Twilio message statuses that mean the text did not and will not go. */
const NOT_SENT = new Set(["failed", "undelivered", "canceled"]);
const HOLDING = ["SUBMITTED", "SENT", "SENDING", "UNCERTAIN"];

/**
 * The client's mobile in international form, read by the business's country,
 * or null for a landline, a number it cannot place, or nothing.
 */
export function toMobileE164(raw: string | null | undefined, country: "AU" | "NZ"): string | null {
  if (!raw) return null;
  const c = raw.replace(/[\s().-]/g, "");
  // Written in international form: trusted for either country.
  if (/^\+614\d{8}$/.test(c)) return c;
  if (/^\+642\d{7,9}$/.test(c)) return c;
  if (country === "AU" && /^04\d{8}$/.test(c)) return `+61${c.slice(1)}`;
  if (country === "NZ" && /^02\d{7,9}$/.test(c)) return `+64${c.slice(1)}`;
  return null;
}

/** "+61412345678" → "+614•••••678": enough to recognise, not to dial. */
export function maskMobile(e164: string): string {
  return `${e164.slice(0, 4)}${"•".repeat(Math.max(0, e164.length - 7))}${e164.slice(-3)}`;
}

function statusOfHolder(status: string): ClientTextResult {
  if (status === "SUBMITTED" || status === "SENT") return { status: "ALREADY_SENT" };
  if (status === "SENDING") return { status: "IN_PROGRESS" };
  return { status: "UNCONFIRMED" };
}

type JobOrg = { name: string; country: string | null } | null;

/**
 * The organisation the job belongs to (RA-7893: from its creator and creation
 * date), for the business name and country in a text. Never the
 * creator's current organisation, which may be a later employer.
 */
export async function jobOrganisation(creatorId: string, createdAt: Date): Promise<JobOrg> {
  const tenant = await getResourceTenant(creatorId, createdAt);
  if (!tenant) return null;
  const select = { name: true, country: true } as const;
  if (tenant.organizationId) {
    return prisma.organization.findUnique({ where: { id: tenant.organizationId }, select });
  }
  const owned = await prisma.organization.findMany({
    where: { ownerId: tenant.ownerId },
    select,
    take: 2,
  });
  return owned.length === 1 ? owned[0] : null;
}

export async function sendClientText(input: {
  inspectionId: string;
  /** The signed-in user who triggered it. The job must bill to their business. */
  actorUserId: string;
  /** The caller's own reach over the job, re-checked under the lock: a technician reassigned while waiting sends nothing. */
  scope: Prisma.InspectionWhereInput;
  kind: ClientTextKind;
  now?: Date;
}): Promise<ClientTextResult> {
  const now = input.now ?? new Date();
  const eventType = `SMS_${input.kind}`;
  let dispatched = false;
  try {
    const job = await prisma.inspection.findUnique({
      where: { id: input.inspectionId },
      select: { userId: true, createdAt: true, client: { select: { userId: true, createdAt: true } } },
    });
    if (!job) return { status: "FAILED" };
    const org = await jobOrganisation(job.userId, job.createdAt);
    const suppress = async (
      reason: SuppressReason,
      recipientClientId: string | null = null,
      mobile: string | null = null,
    ): Promise<ClientTextResult> => {
      await prisma.clientCommsLog.create({
        data: {
          inspectionId: input.inspectionId,
          channel: "SMS",
          recipientClientId,
          eventType,
          recipient: mobile ? maskMobile(mobile) : "(none)",
          status: "SUPPRESSED",
          suppressionReason: reason,
          templateKey: eventType,
          idempotencyKey: `sms:${input.kind}:${input.inspectionId}:suppressed:${reason}:${now.getTime()}`,
        },
        select: { id: true },
      });
      return { status: "SUPPRESSED", reason };
    };

    if (!org) return await suppress("BUSINESS_UNCLEAR");
    const country = org.country === "NZ" ? "NZ" : "AU";
    const billsToCaller = () =>
      resourceBillsToCaller(input.actorUserId, { userId: job.userId, createdAt: job.createdAt });
    if (!(await billsToCaller())) return await suppress("NOT_THIS_BUSINESS");
    // Before anything about the client is read, answered or logged.
    if (job.client && !(await resourceBillsToCaller(input.actorUserId, job.client))) {
      return await suppress("CLIENT_NOT_OURS");
    }
    // Reach, consent and number in one read, so they agree with each other.
    const mayText = async (db: Pick<Prisma.TransactionClient, "inspection">) => {
      const current = await db.inspection.findFirst({
        where: { AND: [{ id: input.inspectionId }, input.scope] },
        select: {
          smsUpdatesEnabled: true,
          smsConsentMobile: true,
          client: { select: { id: true, phone: true, pulseOptOut: true, userId: true, createdAt: true } },
        },
      });
      if (!current) return { reason: "ACCESS_CHANGED", recipientClientId: null, mobile: null } as const;
      const client = current.client;
      const mobile = toMobileE164(client?.phone, country);
      const recipientClientId = client?.id ?? null;
      if (!current.smsUpdatesEnabled) return { reason: "UPDATES_OFF", recipientClientId, mobile } as const;
      if (client?.pulseOptOut) return { reason: "CLIENT_OPTED_OUT", recipientClientId, mobile } as const;
      if (!mobile) return { reason: "NO_MOBILE", recipientClientId, mobile } as const;
      if (mobile !== current.smsConsentMobile) return { reason: "NUMBER_CHANGED", recipientClientId, mobile } as const;
      const clientOwner = { userId: client!.userId, createdAt: client!.createdAt };
      return { reason: undefined, recipientClientId, mobile, clientOwner } as const;
    };

    // Claim under a per-job lock: a second request waits, then sees the claim.
    const claimed = await prisma.$transaction(async (tx) => {
      // $executeRaw: pg_advisory_xact_lock returns void, which $queryRaw cannot read.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`client-sms:${input.inspectionId}:${input.kind}`}))`;
      // Read the clock once the lock is held: a request that waited starts its
      // 30 minutes from the send, not from the tap.
      const claimedAt = input.now ?? new Date();
      const claimKey = `sms:on-the-way:${input.inspectionId}:${claimedAt.getTime()}`;
      const allowed = await mayText(tx);
      if (allowed.reason) {
        return { reason: allowed.reason, recipientClientId: allowed.recipientClientId, mobile: allowed.mobile };
      }
      const { mobile, recipientClientId, clientOwner } = allowed;

      const holder = await tx.clientCommsLog.findFirst({
        where: {
          inspectionId: input.inspectionId,
          eventType,
          status: { in: HOLDING },
          createdAt: { gt: new Date(claimedAt.getTime() - ON_THE_WAY_COOLDOWN_MS) },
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
          data: { status: "UNCERTAIN", suppressionReason: "no_reply" },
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
          recipientClientId,
          eventType,
          recipient: maskMobile(mobile),
          status: "SENDING",
          templateKey: eventType,
          idempotencyKey: claimKey,
          createdAt: claimedAt,
        },
        select: { id: true },
      });
      return { id: row.id, mobile, recipientClientId, clientOwner, claimKey } as const;
    });
    if (claimed.reason) return await suppress(claimed.reason, claimed.recipientClientId, claimed.mobile);
    if (claimed.held !== undefined) return claimed.held;

    // Nothing has gone yet. A refusal from here turns the claim into the record of
    // why, which also frees the job for another try.
    const release = async (status: "SUPPRESSED" | "FAILED", reason: string) => {
      await prisma.clientCommsLog.update({
        where: { id: claimed.id },
        data: { status, suppressionReason: reason },
      });
    };
    let twilio: Awaited<ReturnType<typeof resolveJobTwilio>>;
    let latest: Awaited<ReturnType<typeof mayText>>;
    let stillBills: boolean;
    let clientIsOurs: boolean;
    try {
      // The caller's business and the account after the wait for the lock, so
      // someone removed meanwhile cannot spend its credit and an account
      // disconnected or replaced is never used; then reach, consent and number once more, as the
      // last read before the text goes. A change saved after that came after the
      // text, which cannot be recalled once handed to Twilio.
      stillBills = await billsToCaller();
      clientIsOurs = await resourceBillsToCaller(input.actorUserId, claimed.clientOwner);
      twilio = await resolveJobTwilio({ userId: job.userId, createdAt: job.createdAt });
      latest = await mayText(prisma);
    } catch (err) {
      await release("FAILED", "check_unreadable");
      throw err;
    }
    const sameRecipient =
      latest.mobile === claimed.mobile && latest.recipientClientId === claimed.recipientClientId;
    const refuse = async (reason: SuppressReason): Promise<ClientTextResult> => {
      await release("SUPPRESSED", reason);
      return { status: "SUPPRESSED", reason };
    };
    if (!stillBills) return await refuse("NOT_THIS_BUSINESS");
    if (!clientIsOurs) return await refuse("CLIENT_NOT_OURS");
    if (latest.reason) return await refuse(latest.reason);
    if (!sameRecipient) return await refuse("NUMBER_CHANGED");
    if (!twilio.ok) return await refuse(twilio.reason);

    const business = org.name.trim() || "Your restoration company";
    let sent;
    try {
      dispatched = true;
      sent = await sendResolvedSms(twilio.twilio, {
        to: claimed.mobile,
        body: `${business}: your technician is on the way to your property now.`,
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
        data: { status: "UNCERTAIN", suppressionReason: code },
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
      data: { status: "SUBMITTED", providerMessageId: sent.sid },
    });
    return { status: "SUBMITTED" };
  } catch (err) {
    console.error("[client-text] failed:", err instanceof Error ? err.name : "error");
    return { status: dispatched ? "UNCONFIRMED" : "FAILED" };
  }
}
