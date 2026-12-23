import { createHash } from "crypto";
import type { PrismaClient } from "@prisma/client";
import { escapeHtml } from "@/lib/email";
import { readEnv } from "@/lib/env";
import { deliverEmailOnce } from "@/lib/email-delivery-ledger";
import type { SendMail } from "./delivery";
import { sendThroughProvider } from "./delivery";
import { appUrl } from "./feedback-link";
import { cohort, type CohortRow } from "./cohort";
import { DEFAULT_TIMEZONE, localDay } from "./policy";

/**
 * The founder's own email: the day a trial starts waiting on a decision or its
 * last-chance email is refused, again if another joins it that day, and a Monday round-up while anyone is on trial. Goes only to SIGNUP_ALERT_EMAIL,
 * the address already nominated for alerts; unset means no email, and the
 * Founding Trial page still shows everything.
 */
export async function emailFounder(
  db: PrismaClient,
  opts: { now: Date; needsYou: number; send?: SendMail },
): Promise<"sent" | "not_due" | "not_configured"> {
  const day = localDay(opts.now, DEFAULT_TIMEZONE);
  const monday = (day + 4) % 7 === 1;
  if (!monday && opts.needsYou === 0) return "not_due";
  const to = readEnv("SIGNUP_ALERT_EMAIL")?.trim();
  if (!to) return "not_configured";

  const { trials } = await cohort(db, opts.now);
  const open = trials.filter((t) => !["closed", "ended", "subscribed"].includes(t.state));
  if (open.length === 0) return "not_due";
  const waiting = open.filter((t) => t.state === "decide" || t.state === "email_problem");
  const url = appUrl("/dashboard/admin/founding-trial");

  const line = (t: CohortRow) =>
    `${t.businessName}: ${t.stateText}. ${t.daysLeft} day${t.daysLeft === 1 ? "" : "s"} left, ${t.jobs} job${t.jobs === 1 ? "" : "s"}.`;
  const rest = open.filter((t) => !waiting.includes(t));
  const sections: Array<[string, string[]]> = [
    ["Waiting on you", waiting.map(line)],
    ["On trial", rest.map(line)],
  ];
  const shown = sections.filter(([, lines]) => lines.length);
  const subject = waiting.length
    ? `${waiting.length} trial${waiting.length === 1 ? " needs" : "s need"} your decision`
    : `Founding Trial: ${open.length} business${open.length === 1 ? "" : "es"} on trial`;

  // One email a day for the same businesses. Another one waiting earns another.
  const who = createHash("sha256").update(waiting.map((t) => t.organizationId).sort().join()).digest("hex");
  const idempotencyKey = `ft-founder:${day}:${who.slice(0, 16)}`;
  await deliverEmailOnce({
    idempotencyKey,
    kind: "founding-trial-founder",
    recipient: to,
    payloadIdentity: idempotencyKey,
    recipientMayChange: true,
    send: () =>
      (opts.send ?? sendThroughProvider)({
        to,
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
  return "sent";
}
