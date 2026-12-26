import { createHmac, timingSafeEqual } from "crypto";
import { readEnv } from "@/lib/env";

/**
 * The signed link in every Founding Trial email. It opens a short feedback page
 * with no sign-in, because a tradesperson on site reads email on a phone that
 * is not signed in. The link can only add feedback for one business; it reads
 * nothing back except that business's name.
 *
 * It also names the trial it was sent in and the address it went to. So neither a
 * link from an earlier trial nor one in a mailbox the owner has left can speak for
 * them now. Turning the emails off works from any of them.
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

/** What a link carries: that trial, and a mark of the address it was sent to. */
export interface LinkRef extends TrialRef {
  sentTo: string;
}

/** Says whether two addresses are the same without showing either in a link. */
export const addressMark = (email: string) =>
  createHmac("sha256", secret()).update(`${PREFIX}:address:${email.trim().toLowerCase()}`).digest("base64url").slice(0, 16);

const sign = (named: string) =>
  createHmac("sha256", secret()).update(`${PREFIX}:${named}`).digest("base64url");

export function feedbackToken({ enrolmentId, startedAt, sentTo }: LinkRef): string {
  const named = `${enrolmentId}.${startedAt.getTime()}.${sentTo}`;
  return `${named}.${sign(named)}`;
}

/** What a token names, or null when it was not signed by us. */
export function readFeedbackToken(token: string | null | undefined): LinkRef | null {
  const [enrolmentId, started, sentTo, given, extra] = (token ?? "").split(".");
  if (!enrolmentId || !started || !sentTo || !given || extra !== undefined) return null;
  const expected = Buffer.from(sign(`${enrolmentId}.${started}.${sentTo}`));
  const provided = Buffer.from(given);
  return expected.length === provided.length && timingSafeEqual(expected, provided)
    ? { enrolmentId, startedAt: new Date(Number(started)), sentTo }
    : null;
}

export function appUrl(path: string): string {
  const base = (readEnv("NEXTAUTH_URL") || "https://restoreassist.app").replace(/\/$/, "");
  return `${base}${path}`;
}

/** Opens the page that turns the emails off or on; nothing changes until they press the button. */
export function emailChoiceUrl(trial: LinkRef, emails: "stop" | "start"): string {
  return appUrl(`/trial-feedback?${new URLSearchParams({ token: feedbackToken(trial), emails })}`);
}

/** Where a mail app's own Unsubscribe button posts (RFC 8058). */
export function unsubscribePostUrl(trial: LinkRef): string {
  return appUrl(`/api/trial-feedback?${new URLSearchParams({ token: feedbackToken(trial), emails: "stop" })}`);
}

/** `answer` preselects a choice; nothing is recorded until the person sends it. */
export function feedbackUrl(trial: LinkRef, answer?: string): string {
  const params = new URLSearchParams({ token: feedbackToken(trial) });
  if (answer) params.set("answer", answer);
  return appUrl(`/trial-feedback?${params}`);
}
