import { createHmac, timingSafeEqual } from "crypto";
import { readEnv } from "@/lib/env";

/**
 * The signed link in every Founding Trial email. It opens a short feedback page
 * with no sign-in, because a tradesperson on site reads email on a phone that
 * is not signed in. The link can only add feedback for one business; it reads
 * nothing back except that business's name.
 *
 * It also names the trial it was sent in, so a link from an earlier trial cannot
 * speak for a later one. Turning the emails off works from any of them.
 */

const PREFIX = "founding-trial-feedback";

/** The one secret the app cannot run without, so no email waits on a setting. */
function secret(): string {
  const value = readEnv("NEXTAUTH_SECRET")?.trim();
  if (!value) throw new Error("NEXTAUTH_SECRET is required for Founding Trial feedback links");
  return value;
}

/** One trial of one business: a new grant restarts the same enrolment. */
export interface TrialRef {
  enrolmentId: string;
  startedAt: Date;
}

const sign = (named: string) =>
  createHmac("sha256", secret()).update(`${PREFIX}:${named}`).digest("base64url");

export function feedbackToken({ enrolmentId, startedAt }: TrialRef): string {
  const named = `${enrolmentId}.${startedAt.getTime()}`;
  return `${named}.${sign(named)}`;
}

/** The trial a token names, or null when it was not signed by us. */
export function readFeedbackToken(token: string | null | undefined): TrialRef | null {
  const [enrolmentId, started, given, extra] = (token ?? "").split(".");
  if (!enrolmentId || !started || !given || extra !== undefined) return null;
  const expected = Buffer.from(sign(`${enrolmentId}.${started}`));
  const provided = Buffer.from(given);
  return expected.length === provided.length && timingSafeEqual(expected, provided)
    ? { enrolmentId, startedAt: new Date(Number(started)) }
    : null;
}

export function appUrl(path: string): string {
  const base = (readEnv("NEXTAUTH_URL") || "https://restoreassist.app").replace(/\/$/, "");
  return `${base}${path}`;
}

/** Opens the page that turns the emails off or on; nothing changes until they press the button. */
export function emailChoiceUrl(trial: TrialRef, emails: "stop" | "start"): string {
  return appUrl(`/trial-feedback?${new URLSearchParams({ token: feedbackToken(trial), emails })}`);
}

/** Where a mail app's own Unsubscribe button posts (RFC 8058). */
export function unsubscribePostUrl(trial: TrialRef): string {
  return appUrl(`/api/trial-feedback?${new URLSearchParams({ token: feedbackToken(trial), emails: "stop" })}`);
}

/** `answer` preselects a choice; nothing is recorded until the person sends it. */
export function feedbackUrl(trial: TrialRef, answer?: string): string {
  const params = new URLSearchParams({ token: feedbackToken(trial) });
  if (answer) params.set("answer", answer);
  return appUrl(`/trial-feedback?${params}`);
}
