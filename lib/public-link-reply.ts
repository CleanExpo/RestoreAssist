/**
 * What a failed reply means on a token link page (/capture, /invoices/public,
 * /invite), and what the page says about it.
 *
 * Temporary: a timeout (408), too early (425), a rate limit (429, including a
 * fail-closed limiter) or any 5xx outage. The page offers a retry and never
 * sends the holder back for a new link (UNI-4168, UNI-4169, UNI-4170).
 *
 * Every other failure is the route's permanent answer: 404 and 410 for a bad
 * or spent link, and other 4xx such as the invite route's 409 for an
 * unsupported role. The page shows its existing message for those; a retry
 * would loop for ever.
 *
 * The page cannot tell whether the link is good while the server is failing,
 * so the temporary message promises only what is known.
 */
export type LinkReplyKind = "invalid" | "temporary";

const TEMPORARY_4XX = new Set([408, 425, 429]);

export function linkReplyKind(status: number): LinkReplyKind {
  return status >= 500 || TEMPORARY_4XX.has(status) ? "temporary" : "invalid";
}

export const TEMPORARY_LINK_MESSAGE =
  "This is a temporary problem on our side. Please wait a minute and try again.";
