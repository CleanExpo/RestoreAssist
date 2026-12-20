/**
 * What a failed reply means on a token link page (/capture, /invoices/public).
 *
 * Only "not found" (404) and "gone" (410) say the link itself is bad. Every
 * other failure (a 429 from a fail-closed rate limiter, a 5xx during an
 * outage, an unexpected 4xx) is temporary: the link still works once it
 * clears, so the page must offer a retry and never send the holder back for
 * a new link (UNI-4168, UNI-4169).
 */
export type LinkReplyKind = "invalid" | "temporary";

export function linkReplyKind(status: number): LinkReplyKind {
  return status === 404 || status === 410 ? "invalid" : "temporary";
}
