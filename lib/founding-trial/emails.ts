import { BRAND } from "@/lib/brand";
import { escapeHtml } from "@/lib/email";
import { sanitiseEmailField } from "@/lib/email/sanitise-header";
import { FEEDBACK_ANSWERS } from "./answers";
import { appUrl, emailChoiceUrl, feedbackUrl, unsubscribePostUrl, type LinkRef } from "./feedback-link";
import { DEFAULT_TIMEZONE, type Due } from "./policy";

/**
 * Every email in the Founding Trial programme. Short, one job each, readable on
 * a phone on site. Each says what happens next and never shames anyone.
 */

export interface EmailContext {
  /** The trial its links speak for. */
  trial: LinkRef;
  firstName: string;
  businessName: string;
  timezone: string;
  endsAt: Date;
  /** Jobs the business has created since its trial started. */
  jobs: number;
  finalWeekUntil: Date;
}

export interface TrialEmail {
  subject: string;
  html: string;
  text: string;
  headers: Record<string, string>;
}

const UPGRADE_PATH = "/billing/upgrade?reason=voluntary";

/** "Tuesday 23 March at 1:15 pm AEST", on the business's own clock. */
export function whenText(at: Date, timezone: string, withTime = true): string {
  const format = (timeZone: string) => {
    const date = new Intl.DateTimeFormat("en-AU", {
      weekday: "long",
      day: "numeric",
      month: "long",
      timeZone,
    })
      .format(at)
      .replace(",", "");
    if (!withTime) return date;
    const time = new Intl.DateTimeFormat("en-AU", {
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
      timeZone,
      timeZoneName: "short",
    }).format(at);
    return `${date} at ${time}`;
  };
  try {
    return format(timezone);
  } catch {
    return format(DEFAULT_TIMEZONE);
  }
}

const jobsText = (jobs: number) => `${jobs} job${jobs === 1 ? "" : "s"}`;

interface Body {
  subject: string;
  paragraphs: string[];
  /** The one main button. The feedback answers are buttons of their own. */
  button?: { label: string; url: string };
  askFeedback?: string;
  /** The trial is over, so the footer says "was". */
  over?: boolean;
}

function render(ctx: EmailContext, body: Body): TrialEmail {
  const p = (text: string) =>
    `<p style="margin:0 0 16px;font-size:16px;line-height:1.6;">${escapeHtml(text)}</p>`;
  const link = (label: string, url: string, solid: boolean) =>
    `<a href="${escapeHtml(url)}" style="display:inline-block;margin:0 8px 10px 0;padding:12px 18px;border-radius:6px;font-size:16px;font-weight:600;text-decoration:none;border:1px solid #0b1f3a;${
      solid ? "background:#0b1f3a;color:#ffffff;" : "background:#ffffff;color:#0b1f3a;"
    }">${escapeHtml(label)}</a>`;
  const answers = FEEDBACK_ANSWERS.map((a) => ({
    label: a.label,
    url: feedbackUrl(ctx.trial, a.value),
  }));
  const signOff = `You are getting this because ${ctx.businessName} ${body.over ? "was" : "is"} on the RestoreAssist Founding Trial. Questions? Email ${BRAND.company.supportEmail}.`;
  const stopUrl = emailChoiceUrl(ctx.trial, "stop");
  const stopLabel = "Stop these emails";

  const html = `<!DOCTYPE html>
<html lang="en-AU"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
<body style="margin:0;padding:24px 16px;background:#f3f5f7;color:#0b1f3a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;">
<div style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:8px;padding:28px 24px;">
<p style="margin:0 0 20px;font-size:14px;font-weight:700;">RestoreAssist</p>
${p(`Hi ${ctx.firstName},`)}
${body.paragraphs.map(p).join("\n")}
${body.button ? `<div style="margin:8px 0 14px;">${link(body.button.label, body.button.url, true)}</div>` : ""}
${body.askFeedback ? `${p(body.askFeedback)}<div style="margin:0 0 8px;">${answers.map((a) => link(a.label, a.url, false)).join("")}</div>` : ""}
<p style="margin:20px 0 0;font-size:13px;line-height:1.5;color:#51617a;">${escapeHtml(signOff)} <a href="${escapeHtml(stopUrl)}" style="color:#51617a;">${stopLabel}</a></p>
</div></body></html>`;

  const text = [
    `Hi ${ctx.firstName},`,
    ...body.paragraphs,
    ...(body.button ? [`${body.button.label}: ${body.button.url}`] : []),
    ...(body.askFeedback
      ? [body.askFeedback, answers.map((a) => `${a.label}: ${a.url}`).join("\n")]
      : []),
    signOff,
    `${stopLabel}: ${stopUrl}`,
  ].join("\n\n");

  return {
    subject: sanitiseEmailField(body.subject),
    html,
    text,
    headers: {
      "List-Unsubscribe": `<${unsubscribePostUrl(ctx.trial)}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    },
  };
}

function endNotice(ctx: EmailContext, daysLeft: number): Body {
  const when = whenText(ctx.endsAt, ctx.timezone);
  const inDays = daysLeft <= 0 ? "today" : daysLeft === 1 ? "tomorrow" : `in ${daysLeft} days`;
  const lastChance = daysLeft <= 1;
  return {
    subject: lastChance
      ? `Last chance: your RestoreAssist trial ends ${inDays}`
      : `Your RestoreAssist trial ends ${inDays}`,
    paragraphs: [
      `Your free trial of RestoreAssist ends ${inDays}, on ${when}.`,
      ctx.jobs > 0
        ? `${ctx.businessName} has set up ${jobsText(ctx.jobs)} so far. To keep creating reports after that, choose your plan.`
        : "To keep creating reports after that, choose your plan.",
      // Checkout moves the first charge to the trial's end only while the end is
      // more than 48 hours off, so the promise stops well before that.
      ...(daysLeft >= 5
        ? ["If you choose at least three days before then, you keep every free day, and your first payment is not taken until the trial ends."]
        : []),
      "If you do nothing, you will not be put on a paid plan. Your jobs and reports stay saved, and you can still sign in to see them.",
    ],
    button: { label: "Choose your plan", url: appUrl(UPGRADE_PATH) },
    ...(lastChance
      ? { askFeedback: "Not going ahead? Tell us how it went, so we can fix it. Pick an answer and press Send on the page that opens." }
      : {}),
  };
}

function feedbackEmail(ctx: EmailContext, due: Extract<Due, { kind: "feedback" }>): Body {
  const until = whenText(ctx.finalWeekUntil, ctx.timezone, false);
  switch (due.step) {
    case "weekly":
      return {
        subject: "How did RestoreAssist go this week?",
        paragraphs: [
          "One quick question. Pick an answer, add a line if something should be fixed, changed or added, and press Send. It takes under a minute and you do not need to sign in.",
        ],
        askFeedback: "How did it go this week?",
      };
    case "reminder":
      return {
        subject: "We have not heard from you in two weeks",
        paragraphs: [
          "Your free trial includes weekly feedback. It is how we decide what to fix, change and add next.",
          "Pick an answer below and press Send on the page that opens. If you have been flat out and have not used it, that is useful to know too.",
        ],
        askFeedback: "How is RestoreAssist going for you?",
      };
    case "weekly_after_reminder":
      return {
        subject: "Is something stopping you from using RestoreAssist?",
        paragraphs: [
          "If something is in your way, tell us what it is and we will look at it. If you would rather talk, leave your number in the box and we will call you.",
          "Pick an answer below and press Send on the page that opens.",
        ],
        askFeedback: "How is it going?",
      };
    case "final_week":
      return {
        subject: "Do you want to keep your RestoreAssist trial?",
        paragraphs: [
          `We have not had feedback from ${ctx.businessName} for four weeks. The free trial includes feedback, so we are giving you one extra week to send some, until ${until}.`,
          "To keep your trial going, pick an answer below and press Send on the page that opens. Without it, we may close the trial early. Your jobs and reports stay saved either way.",
        ],
        askFeedback: "How has it been?",
      };
    case "final_nudge":
      return {
        subject: `Your extra week ends on ${until}`,
        paragraphs: [
          `This is the last reminder before your extra week ends on ${until}. To keep your trial going, pick an answer below and press Send on the page that opens.`,
        ],
        askFeedback: "How has it been?",
      };
  }
}

export function trialEmail(
  due: Extract<Due, { kind: "end_notice" | "feedback" }>,
  ctx: EmailContext,
): TrialEmail {
  return render(ctx, due.kind === "end_notice" ? endNotice(ctx, due.daysLeft) : feedbackEmail(ctx, due));
}

/**
 * Sent when the founder closes a trial, never by the daily run. "early": closed
 * before the reminders ran out, so silence is not the reason. "ended": it had
 * already run out, and only the free add-ons go. Not sent to a business that
 * turned these emails off.
 */
export function trialClosedEmail(ctx: EmailContext, why: "silent" | "early" | "ended"): TrialEmail {
  if (why === "ended") {
    return render(ctx, {
      subject: "Your RestoreAssist trial has ended",
      over: true,
      paragraphs: [
        `The free trial for ${ctx.businessName} has ended, so we have turned off any free add-ons that came with it.`,
        "Your jobs and reports are still saved, and you have not been charged for the trial.",
        "If you have technicians, each of them needs a paid technician seat to keep working. Seats you already pay for still count. Choose a plan first, then check your Team page.",
        `If you want to keep going, choose a plan, or email ${BRAND.company.supportEmail} if you need more time.`,
      ],
      button: { label: "Choose your plan", url: appUrl(UPGRADE_PATH) },
      askFeedback: "What got in the way? Pick an answer and press Send on the page that opens.",
    });
  }
  return render(ctx, {
    subject: "Your RestoreAssist trial has been closed",
    over: true,
    paragraphs: [
      `We have closed the free trial for ${ctx.businessName}${why === "silent" ? " because we had not heard from you" : ""}.`,
      "Your jobs and reports are still saved, and you have not been charged for the trial.",
      "If you have technicians, each of them needs a paid technician seat to keep working. Seats you already pay for still count. Choose a plan first, then check your Team page.",
      `If you want to keep going, choose a plan, or email ${BRAND.company.supportEmail} and we will look at reopening the trial.`,
    ],
    button: { label: "Choose your plan", url: appUrl(UPGRADE_PATH) },
    askFeedback: "What got in the way? Pick an answer and press Send on the page that opens.",
  });
}
