import { createHash } from "crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { dailyRunSlot } from "@/lib/cron/production-schedule";
import { escapeHtml } from "@/lib/email";
import { sanitiseEmailField } from "@/lib/email/sanitise-header";
import { readEnv } from "@/lib/env";
import { EmailDeliveryPending, deliverEmailOnce } from "@/lib/email-delivery-ledger";
import type { SendMail } from "./delivery";
import { sendThroughProvider } from "./delivery";
import { appUrl } from "./feedback-link";
import { cohort, type CohortRow } from "./cohort";
import { DEFAULT_TIMEZONE, localDay } from "./policy";

const KIND = "founding-trial-founder";

export type FounderEmail = "sent" | "already_sent" | "not_due" | "not_configured" | "unconfirmed";

/**
 * The founder's own email: when a trial starts waiting on them, with a Monday
 * round-up while anyone is on trial, and one more for each business whose last-chance
 * email may not have arrived. What is owed is on record, so an email that was refused
 * is tried again each hour until it goes. Goes only to SIGNUP_ALERT_EMAIL, the address
 * already nominated for alerts; unset means no email, and the Founding Trial page
 * still shows everything. Tries every one, then throws if any was refused.
 */
export async function emailFounder(
  db: PrismaClient,
  opts: { now: Date; send?: SendMail },
): Promise<FounderEmail> {
  const { trials } = await cohort(db, opts.now);
  const open = trials.filter((t) => !["closed", "ended", "subscribed"].includes(t.state));
  if (open.length === 0) return "not_due";

  // The day of the morning run this belongs to, so nothing new starts at midnight.
  const day = localDay(dailyRunSlot("founding-trial", opts.now), DEFAULT_TIMEZONE);
  const prefix = `ft-founder:${day}:`;
  const owed = open.some((t) => t.founderOwed);
  const monday = (day + 4) % 7 === 1;
  const summaryDue =
    owed ||
    (monday &&
      (await db.outboundEmailDelivery.count({
        where: { kind: KIND, idempotencyKey: { startsWith: prefix }, status: "SENT" },
      })) === 0);
  const inDoubt = open.filter((t) => t.lastChanceInDoubt);
  if (!summaryDue && inDoubt.length === 0) return monday ? "already_sent" : "not_due";
  const to = readEnv("SIGNUP_ALERT_EMAIL")?.trim();
  if (!to) return "not_configured";

  const outcomes: FounderEmail[] = [];
  const refusals: unknown[] = [];
  // One refused email never holds back the others.
  const refused = (err: unknown) => void refusals.push(err);
  for (const t of inDoubt) {
    await deliver(`ft-founder:last-chance:${t.organizationId}:${t.endsAt}`, {
      subject: `Ring ${sanitiseEmailField(t.businessName)}: their trial is about to end`,
      sections: [["Their last-chance email may not have reached them", [line(t), ...(t.phone ? [`Phone: ${t.phone}`] : [])]]],
    }).then((outcome) => outcomes.push(outcome), refused);
  }
  if (summaryDue) {
    const waiting = open.filter((t) => ["decide", "ending", "email_problem"].includes(t.state));
    // One a day for the same businesses and reasons. Anything new earns another.
    const who = createHash("sha256").update(waiting.map((t) => `${t.organizationId}:${t.state}`).sort().join()).digest("hex");
    await deliver(prefix + who.slice(0, 16), {
      subject: waiting.length
        ? `${waiting.length} trial${waiting.length === 1 ? " needs" : "s need"} you`
        : `Founding Trial: ${open.length} business${open.length === 1 ? "" : "es"} on trial`,
      sections: [
        ["Waiting on you", waiting.map(line)],
        ["On trial", open.filter((t) => !waiting.includes(t)).map(line)],
      ],
    }).then(async (outcome) => {
      outcomes.push(outcome);
      // Unconfirmed stays owed, so tomorrow's email asks again.
      if (outcome !== "unconfirmed" && waiting.length) await told(waiting);
    }, refused);
  }
  if (refusals.length) throw refusals[0];
  return outcomes.find((o) => o === "unconfirmed") ?? outcomes.find((o) => o === "sent") ?? "already_sent";

  /** Leaves updatedAt alone, or a staff page already open would be refused as out of date. */
  async function told(rows: CohortRow[]): Promise<void> {
    await db.$executeRaw(Prisma.sql`
      UPDATE "FoundingTrialEnrolment" SET "founderToldAt" = ${opts.now.toISOString()}::timestamptz AT TIME ZONE 'UTC'
      WHERE "organizationId" IN (${Prisma.join(rows.map((t) => t.organizationId))})`);
  }

  async function deliver(
    key: string,
    { subject, sections }: { subject: string; sections: Array<[string, string[]]> },
  ): Promise<"sent" | "already_sent" | "unconfirmed"> {
    const shown = sections.filter(([, lines]) => lines.length);
    const url = appUrl("/dashboard/admin/founding-trial");
    const attempt = (idempotencyKey: string) =>
      deliverEmailOnce({
        idempotencyKey,
        kind: KIND,
        recipient: to!,
        payloadIdentity: idempotencyKey,
        recipientMayChange: true,
        send: () =>
          (opts.send ?? sendThroughProvider)({
            to: to!,
            subject,
            html: `<div style="font-family:Helvetica,Arial,sans-serif;max-width:560px;color:#0b1f3a;">${shown
              .map(
                ([title, lines]) =>
                  `<h2 style="font-size:17px;">${title}</h2><ul>${lines.map((l) => `<li style="margin:0 0 8px;">${escapeHtml(l)}</li>`).join("")}</ul>`,
              )
              .join("")}<p><a href="${escapeHtml(url)}">Open the Founding Trial page</a></p></div>`,
            text: `${shown.map(([title, lines]) => `${title}\n${lines.map((l) => `- ${l}`).join("\n")}`).join("\n\n")}\n\n${url}`,
          }),
      });
    try {
      // As for the businesses' own notices: an unknown outcome earns one more try.
      const { replayed } = await attempt(key).catch((err) => {
        if (err instanceof EmailDeliveryPending && err.state === "AMBIGUOUS") return attempt(`${key}#2`);
        throw err;
      });
      return replayed ? "already_sent" : "sent";
    } catch (err) {
      if (err instanceof EmailDeliveryPending) return "unconfirmed";
      throw err;
    }
  }
}

const line = (t: CohortRow) =>
  `${t.businessName}: ${t.stateText}. ${t.daysLeft} day${t.daysLeft === 1 ? "" : "s"} left, ${t.jobs} job${t.jobs === 1 ? "" : "s"}.`;
