/**
 * Voice + Phone + SMS add-on — the first two client texts (owner decision
 * 17/12/2026):
 *   ON_THE_WAY    the technician taps "Text client: on my way"
 *   VISIT_BOOKED  a site visit (e.g. a drying check) is booked on the job
 *
 * A text goes only when ALL of these hold, else nothing is sent and a
 * SUPPRESSED row records why:
 *   - texts are turned on for the job (Inspection.smsUpdatesEnabled, default
 *     off; a separate consent from email updates) and NO client linked to
 *     the job (job or report) has opted out;
 *   - there is a mobile on the job, read by the country of the business the
 *     job belongs to (AU 04…, NZ 02…), never the creator's current one;
 *   - the job bills to the caller's business, and that business has the
 *     add-on and its own Twilio connected (resolveJobTwilio: the JOB's
 *     business, never whoever is signed in).
 *
 * At most once:
 *   - ON_THE_WAY: one per job in any rolling 30 minutes;
 *   - VISIT_BOOKED: one per job per visit start time, so a retried booking
 *     at the same time does not text again.
 * The claim is taken under a per-job lock in ClientCommsLog before sending.
 * A definite failure releases it for a retry; an uncertain one (timeout,
 * lost reply) keeps it, because the text may have gone.
 *
 * Privacy: the log keeps a masked number and a short error code, never the
 * full mobile or Twilio's message text. Never throws.
 */
import { prisma } from "@/lib/prisma";
import { formatVisitWindow, resolveTimeZone } from "@/lib/calendar/zoned-time";
import { getResourceTenant, resourceBillsToCaller } from "@/lib/organization-credits";
import {
  isDefinitiveSmsFailure,
  resolveJobTwilio,
  sendResolvedSms,
  TwilioSendError,
} from "./twilio-client";

export type ClientTextKind = "ON_THE_WAY" | "VISIT_BOOKED";

export type SuppressReason =
  | "UPDATES_OFF"
  | "CLIENT_OPTED_OUT"
  | "NO_MOBILE"
  | "NOT_THIS_BUSINESS"
  | "ADDON_INACTIVE"
  | "NOT_CONNECTED"
  | "NOT_SCHEDULED"
  | "VISIT_PASSED";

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
  NOT_THIS_BUSINESS: "This job belongs to another business, so it can't be texted from here.",
  ADDON_INACTIVE: "Texts need the Voice + Phone + SMS add-on.",
  NOT_CONNECTED: "Connect your Twilio account in Settings → AI Providers and click 'Check account' before texts can be sent.",
  VISIT_PASSED: "That visit has already started, so no booking text was sent.",
  NOT_SCHEDULED: "That visit is no longer booked.",
};

const ON_THE_WAY_COOLDOWN_MS = 30 * 60 * 1000;
/** A send still "in progress" after this long is treated as uncertain. */
const STALE_SENDING_MS = 5 * 60 * 1000;
/** Rows that hold the claim: sent, being sent, or possibly sent. */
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

export function clientTextBody(kind: ClientTextKind, business: string, when?: string): string {
  if (kind === "ON_THE_WAY") return `${business}: your technician is on the way to your property now.`;
  return `${business}: your next site visit is booked for ${when}.`;
}

function statusOfHolder(status: string): ClientTextResult {
  if (status === "SUBMITTED" || status === "SENT") return { status: "ALREADY_SENT" };
  if (status === "SENDING") return { status: "IN_PROGRESS" };
  return { status: "UNCONFIRMED" };
}

type JobOrg = { name: string; timezone: string | null; country: string | null } | null;

/**
 * The organisation the job belongs to (RA-7893: from its creator and creation
 * date), for the business name, country and time zone in a text. Never the
 * creator's current organisation, which may be a later employer.
 */
async function jobOrganisation(creatorId: string, createdAt: Date): Promise<JobOrg> {
  const tenant = await getResourceTenant(creatorId, createdAt);
  if (!tenant) return null;
  const select = { name: true, timezone: true, country: true } as const;
  if (tenant.organizationId) {
    return prisma.organization.findUnique({ where: { id: tenant.organizationId }, select });
  }
  const owner = await prisma.user.findUnique({
    where: { id: tenant.ownerId },
    select: { organization: { select } },
  });
  return owner?.organization ?? null;
}

export async function sendClientText(input: {
  inspectionId: string;
  /** The signed-in user who triggered it. The job must bill to their business. */
  actorUserId: string;
  kind: ClientTextKind;
  appointmentId?: string;
  /** The time zone the booking was made in (the route's). */
  timeZone?: string;
  now?: Date;
}): Promise<ClientTextResult> {
  const now = input.now ?? new Date();
  const eventType = `SMS_${input.kind}`;
  try {
    const job = await prisma.inspection.findUnique({
      where: { id: input.inspectionId },
      select: {
        userId: true,
        createdAt: true,
        smsUpdatesEnabled: true,
        insuredPhone: true,
        client: { select: { id: true, phone: true, pulseOptOut: true } },
        report: { select: { client: { select: { id: true, phone: true, pulseOptOut: true } } } },
      },
    });
    if (!job) return { status: "FAILED" };
    const org = await jobOrganisation(job.userId, job.createdAt);
    const country: "AU" | "NZ" = org?.country === "NZ" ? "NZ" : "AU";
    // Prefer the job client and record the chosen recipient even if the job changes later.
    const client = job.client ?? job.report?.client;
    const mobile = toMobileE164(client ? client.phone : job.insuredPhone, country);

    const log = (data: { status: string; reason?: string | null; key: string; recipient?: string }) =>
      prisma.clientCommsLog.create({
        data: {
          inspectionId: input.inspectionId,
          channel: "SMS",
          recipientClientId: client?.id ?? null,
          eventType,
          recipient: data.recipient ?? (mobile ? maskMobile(mobile) : "(none)"),
          status: data.status,
          suppressionReason: data.reason ?? null,
          templateKey: eventType,
          idempotencyKey: data.key,
        },
        select: { id: true },
      });
    const suppress = async (reason: SuppressReason): Promise<ClientTextResult> => {
      await log({ status: "SUPPRESSED", reason, key: `sms:${input.kind}:${input.inspectionId}:suppressed:${reason}:${now.getTime()}` });
      return { status: "SUPPRESSED", reason };
    };

    if (!job.smsUpdatesEnabled) return await suppress("UPDATES_OFF");
    if (job.client?.pulseOptOut || job.report?.client?.pulseOptOut) return await suppress("CLIENT_OPTED_OUT");
    if (!mobile) return await suppress("NO_MOBILE");
    if (!(await resourceBillsToCaller(input.actorUserId, { userId: job.userId, createdAt: job.createdAt }))) {
      return await suppress("NOT_THIS_BUSINESS");
    }
    const twilio = await resolveJobTwilio({ userId: job.userId, createdAt: job.createdAt });
    if (!twilio.ok) return await suppress(twilio.reason);

    let when: string | undefined;
    let claimKey: string;
    if (input.kind === "VISIT_BOOKED") {
      const appt = input.appointmentId
        ? await prisma.jobAppointment.findUnique({
            where: { id: input.appointmentId },
            select: { status: true, startsAt: true, endsAt: true, inspectionId: true },
          })
        : null;
      if (!appt || appt.inspectionId !== input.inspectionId || appt.status !== "SCHEDULED") {
        return { status: "SUPPRESSED", reason: "NOT_SCHEDULED" };
      }
      if (appt.startsAt <= now) return await suppress("VISIT_PASSED");
      when = formatVisitWindow(appt.startsAt, appt.endsAt, resolveTimeZone(input.timeZone ?? org?.timezone), country);
      claimKey = `sms:visit-booked:${input.inspectionId}:${appt.startsAt.toISOString()}`;
    } else {
      claimKey = `sms:on-the-way:${input.inspectionId}:${now.getTime()}`;
    }

    // Claim under a per-job lock: a second request waits, then sees the claim.
    const claimed = await prisma.$transaction(async (tx) => {
      // $executeRaw: pg_advisory_xact_lock returns void, which $queryRaw cannot read.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`client-sms:${input.inspectionId}:${input.kind}`}))`;
      const current = await tx.inspection.findUnique({
        where: { id: input.inspectionId },
        select: { smsUpdatesEnabled: true },
      });
      if (!current?.smsUpdatesEnabled) return { reason: "UPDATES_OFF" } as const;
      if (input.kind === "VISIT_BOOKED") {
        const visit = await tx.jobAppointment.findUnique({
          where: { id: input.appointmentId },
          select: { inspectionId: true, status: true },
        });
        if (!visit || visit.inspectionId !== input.inspectionId || visit.status !== "SCHEDULED") {
          return { reason: "NOT_SCHEDULED" } as const;
        }
      }
      const holder = await tx.clientCommsLog.findFirst({
        where:
          input.kind === "ON_THE_WAY"
            ? {
                inspectionId: input.inspectionId,
                eventType,
                status: { in: HOLDING },
                createdAt: { gt: new Date(now.getTime() - ON_THE_WAY_COOLDOWN_MS) },
              }
            : { idempotencyKey: claimKey, status: { in: HOLDING } },
        orderBy: { createdAt: "desc" },
        select: { id: true, status: true, createdAt: true },
      });
      // A send that never finished (the server stopped mid-send) is not left
      // "in progress" for ever: it becomes uncertain. It still blocks a resend,
      // because the text may have gone.
      if (holder?.status === "SENDING" && holder.createdAt.getTime() < now.getTime() - STALE_SENDING_MS) {
        await tx.clientCommsLog.update({
          where: { id: holder.id },
          data: { status: "UNCERTAIN", suppressionReason: "no_reply" },
        });
        return { held: "UNCERTAIN" } as const;
      }
      if (holder) return { held: holder.status } as const;
      const row = await tx.clientCommsLog.create({
        data: {
          inspectionId: input.inspectionId,
          channel: "SMS",
          recipientClientId: client?.id ?? null,
          eventType,
          recipient: maskMobile(mobile),
          status: "SENDING",
          templateKey: eventType,
          idempotencyKey: claimKey,
          createdAt: now,
        },
        select: { id: true },
      });
      return { id: row.id } as const;
    });
    if (claimed.reason === "UPDATES_OFF") return await suppress(claimed.reason);
    if (claimed.reason === "NOT_SCHEDULED") return { status: "SUPPRESSED", reason: claimed.reason };
    if (claimed.held !== undefined) return statusOfHolder(claimed.held);

    const business = (org?.name ?? "").trim() || "Your restoration company";
    try {
      const sent = await sendResolvedSms(twilio.twilio, {
        to: mobile,
        body: clientTextBody(input.kind, business, when),
      });
      await prisma.clientCommsLog.update({
        where: { id: claimed.id },
        data: { status: "SUBMITTED", providerMessageId: sent.sid },
      });
      return { status: "SUBMITTED" };
    } catch (err) {
      const code =
        err instanceof TwilioSendError ? `twilio_${err.code ?? err.status ?? "refused"}` : "no_reply";
      if (isDefinitiveSmsFailure(err)) {
        // Twilio did not take it: release the claim so a retry can send.
        await prisma.clientCommsLog.update({
          where: { id: claimed.id },
          data: { status: "FAILED", suppressionReason: code, idempotencyKey: `${claimKey}:failed:${claimed.id}` },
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
  } catch (err) {
    console.error("[client-text] failed:", err instanceof Error ? err.name : "error");
    return { status: "FAILED" };
  }
}
