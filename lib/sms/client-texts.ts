/**
 * Voice + Phone + SMS add-on — the first two client texts (owner decision
 * 17/12/2026):
 *   ON_THE_WAY    the technician taps "Text client: on my way"
 *   VISIT_BOOKED  a site visit (e.g. a drying check) is booked on the job
 *
 * A text goes only when ALL of these hold, else a SUPPRESSED row records why:
 *   - the job's client updates are switched on (Inspection.pulseEnabled, the
 *     existing per-job opt-in, default off) and the client has not opted out;
 *   - there is an Australian or New Zealand mobile on the job;
 *   - the workspace has the add-on and its own Twilio connected
 *     (sendWorkspaceSms checks both, every time).
 *
 * Each text is claimed once in ClientCommsLog (unique idempotencyKey) before
 * sending, so a double tap or a retried request never sends twice. Never
 * throws: a text is never allowed to fail the action that triggered it.
 */
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { formatVisitWindow, resolveTimeZone } from "@/lib/calendar/zoned-time";
import { sendWorkspaceSms } from "./twilio-client";

export type ClientTextKind = "ON_THE_WAY" | "VISIT_BOOKED";

export type ClientTextResult =
  | { status: "SENT" }
  | { status: "ALREADY_SENT" }
  | { status: "SUPPRESSED"; reason: SuppressReason }
  | { status: "FAILED" };

export type SuppressReason =
  | "UPDATES_OFF"
  | "CLIENT_OPTED_OUT"
  | "NO_MOBILE"
  | "ADDON_INACTIVE"
  | "NOT_CONNECTED"
  | "NOT_SCHEDULED";

/** Plain words for the person who pressed the button. */
export const SUPPRESS_MESSAGE: Record<SuppressReason, string> = {
  UPDATES_OFF: "Client updates are off for this job. Turn them on to text the client.",
  CLIENT_OPTED_OUT: "This client asked not to receive updates.",
  NO_MOBILE: "There's no Australian or New Zealand mobile number on this job.",
  ADDON_INACTIVE: "Texts need the Voice + Phone + SMS add-on.",
  NOT_CONNECTED: "Connect your Twilio account in Settings → AI Providers.",
  NOT_SCHEDULED: "That visit is no longer booked.",
};

/** 30 minutes: one "on my way" per window, so a double tap sends once. */
const ON_THE_WAY_WINDOW_MS = 30 * 60 * 1000;

/** An AU (04…) or NZ (02…) mobile in international form, or null. */
export function toMobileE164(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const c = raw.replace(/[\s().-]/g, "");
  if (/^04\d{8}$/.test(c)) return `+61${c.slice(1)}`;
  if (/^\+614\d{8}$/.test(c)) return c;
  if (/^02\d{7,9}$/.test(c)) return `+64${c.slice(1)}`;
  if (/^\+642\d{7,9}$/.test(c)) return c;
  return null;
}

export function clientTextBody(
  kind: ClientTextKind,
  business: string,
  when?: string,
): string {
  if (kind === "ON_THE_WAY") return `${business}: your technician is on the way to your property now.`;
  return `${business}: your next site visit is booked for ${when}.`;
}

export async function sendClientText(input: {
  inspectionId: string;
  /** The signed-in user who triggered it: the add-on is checked for them. */
  actorUserId: string;
  kind: ClientTextKind;
  appointmentId?: string;
  now?: Date;
}): Promise<ClientTextResult> {
  const now = input.now ?? new Date();
  const eventType = `SMS_${input.kind}`;
  const idempotencyKey =
    input.kind === "VISIT_BOOKED"
      ? `sms:visit-booked:${input.appointmentId}`
      : `sms:on-the-way:${input.inspectionId}:${Math.floor(now.getTime() / ON_THE_WAY_WINDOW_MS)}`;
  try {
    const job = await prisma.inspection.findUnique({
      where: { id: input.inspectionId },
      select: {
        pulseEnabled: true,
        insuredPhone: true,
        client: { select: { phone: true, pulseOptOut: true } },
        user: { select: { organization: { select: { name: true, timezone: true, country: true } } } },
      },
    });
    if (!job) return { status: "FAILED" };
    const mobile = toMobileE164(job.client?.phone) ?? toMobileE164(job.insuredPhone);
    const recipient = mobile ?? "(none)";

    // Claim the text first. A second attempt finds the claim and stops.
    const claim = async (status: string, suppressionReason: string | null, key = idempotencyKey) => {
      try {
        const row = await prisma.clientCommsLog.create({
          data: {
            inspectionId: input.inspectionId,
            channel: "SMS",
            eventType,
            recipient,
            status,
            suppressionReason,
            templateKey: eventType,
            idempotencyKey: key,
          },
          select: { id: true },
        });
        return row.id;
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") return null;
        throw err;
      }
    };
    const suppress = async (reason: SuppressReason): Promise<ClientTextResult> => {
      // Recorded once per reason under its own key, so fixing the cause (say,
      // turning client updates on) and pressing again can still send.
      await claim("SUPPRESSED", reason, `${idempotencyKey}:suppressed:${reason}`);
      return { status: "SUPPRESSED", reason };
    };

    if (!job.pulseEnabled) return suppress("UPDATES_OFF");
    if (job.client?.pulseOptOut) return suppress("CLIENT_OPTED_OUT");
    if (!mobile) return suppress("NO_MOBILE");

    let when: string | undefined;
    const org = job.user?.organization;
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
      when = formatVisitWindow(
        appt.startsAt,
        appt.endsAt,
        resolveTimeZone(org?.timezone),
        org?.country === "NZ" ? "NZ" : "AU",
      );
    }

    const claimId = await claim("SENDING", null);
    if (!claimId) return { status: "ALREADY_SENT" };

    const business = (org?.name ?? "").trim() || "Your restoration company";
    let outcome: Awaited<ReturnType<typeof sendWorkspaceSms>>;
    try {
      outcome = await sendWorkspaceSms(input.actorUserId, {
        to: mobile,
        body: clientTextBody(input.kind, business, when),
      });
    } catch (err) {
      await prisma.clientCommsLog.update({
        where: { id: claimId },
        // The key is released (renamed) so a retry can send.
        data: {
          status: "FAILED",
          suppressionReason: err instanceof Error ? err.message.slice(0, 200) : "send failed",
          idempotencyKey: `${idempotencyKey}:failed:${claimId}`,
        },
      });
      return { status: "FAILED" };
    }
    if (!outcome.ok) {
      await prisma.clientCommsLog.update({
        where: { id: claimId },
        data: {
          status: "SUPPRESSED",
          suppressionReason: outcome.reason,
          idempotencyKey: `${idempotencyKey}:suppressed:${claimId}`,
        },
      });
      return { status: "SUPPRESSED", reason: outcome.reason };
    }
    await prisma.clientCommsLog.update({
      where: { id: claimId },
      data: { status: "SENT", providerMessageId: outcome.sid },
    });
    return { status: "SENT" };
  } catch (err) {
    console.error("[client-text] failed:", err instanceof Error ? err.message : err);
    return { status: "FAILED" };
  }
}
