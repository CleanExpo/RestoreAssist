/**
 * What a failed reply means on a token link page (/capture, /invoices/public,
 * /invite), and what the page says about it.
 *
 * Only "not found" (404) and "gone" (410) say the link itself is bad. Every
 * other failure (a 429 from a fail-closed rate limiter, a 5xx during an
 * outage, an unexpected 4xx) is temporary: the page offers a retry and never
 * sends the holder back for a new link (UNI-4168, UNI-4169, UNI-4170).
 *
 * The page cannot tell whether the link is good while the server is failing,
 * so the message promises only what is known.
 */
export type LinkReplyKind = "invalid" | "temporary";

export function linkReplyKind(status: number): LinkReplyKind {
  return status === 404 || status === 410 ? "invalid" : "temporary";
}

export const TEMPORARY_LINK_MESSAGE =
  "This is a temporary problem on our side. Please wait a minute and try again.";
