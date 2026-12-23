import { createHmac, timingSafeEqual } from "crypto";
import { readEnv } from "@/lib/env";

/**
 * The signed link in every Founding Trial email. It opens a short feedback page
 * with no sign-in, because a tradesperson on site reads email on a phone that
 * is not signed in. The link can only add feedback for one business; it reads
 * nothing back except that business's name.
 */

const PREFIX = "founding-trial-feedback";

/** The one secret the app cannot run without, so no email waits on a setting. */
function secret(): string {
  const value = readEnv("NEXTAUTH_SECRET")?.trim();
  if (!value) throw new Error("NEXTAUTH_SECRET is required for Founding Trial feedback links");
  return value;
}

const sign = (enrolmentId: string) =>
  createHmac("sha256", secret()).update(`${PREFIX}:${enrolmentId}`).digest("base64url");

export function feedbackToken(enrolmentId: string): string {
  return `${enrolmentId}.${sign(enrolmentId)}`;
}

/** The enrolment a token names, or null when it was not signed by us. */
export function readFeedbackToken(token: string | null | undefined): string | null {
  const [enrolmentId, given, extra] = (token ?? "").split(".");
  if (!enrolmentId || !given || extra !== undefined) return null;
  const expected = Buffer.from(sign(enrolmentId));
  const provided = Buffer.from(given);
  return expected.length === provided.length && timingSafeEqual(expected, provided)
    ? enrolmentId
    : null;
}

export function appUrl(path: string): string {
  const base = (readEnv("NEXTAUTH_URL") || "https://restoreassist.app").replace(/\/$/, "");
  return `${base}${path}`;
}

/** Opens the page that turns the emails off or on; nothing changes until they press the button. */
export function emailChoiceUrl(enrolmentId: string, emails: "stop" | "start"): string {
  return appUrl(`/trial-feedback?${new URLSearchParams({ token: feedbackToken(enrolmentId), emails })}`);
}

/** Where a mail app's own Unsubscribe button posts (RFC 8058). */
export function unsubscribePostUrl(enrolmentId: string): string {
  return appUrl(`/api/trial-feedback?${new URLSearchParams({ token: feedbackToken(enrolmentId), emails: "stop" })}`);
}

/** `answer` preselects a choice; nothing is recorded until the person sends it. */
export function feedbackUrl(enrolmentId: string, answer?: string): string {
  const params = new URLSearchParams({ token: feedbackToken(enrolmentId) });
  if (answer) params.set("answer", answer);
  return appUrl(`/trial-feedback?${params}`);
}
