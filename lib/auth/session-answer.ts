/**
 * What the server says about who is signed in (RA-9325).
 *
 * next-auth's own client cannot tell "nobody is signed in" from "the question
 * never got an answer": it turns both into a null session. In a basement with no
 * signal that signs a technician out. This keeps the two apart.
 *
 *   "signed-in"   the server named a user
 *   "signed-out"  the server answered and named nobody
 *   "no-answer"   no signal, a server error, the service worker's offline reply,
 *                 or a page from something in between (a hotel Wi-Fi login)
 */
export type SessionAnswer = "signed-in" | "signed-out" | "no-answer";

/** Give up on a connection that hangs rather than fails. */
const ANSWER_TIMEOUT_MS = 15_000;

export async function askWhoIsSignedIn(): Promise<SessionAnswer> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ANSWER_TIMEOUT_MS);
  try {
    const response = await fetch("/api/auth/session", {
      credentials: "same-origin",
      cache: "no-store",
      signal: controller.signal,
    });
    if (!response.ok) return "no-answer";
    const body: unknown = await response.json();
    // next-auth answers `{}` (or null) for nobody. A revoked or expired session
    // comes back without its user (lib/auth.ts), which is also nobody.
    if (body === null) return "signed-out";
    if (typeof body !== "object" || Array.isArray(body)) return "no-answer";
    return (body as { user?: unknown }).user ? "signed-in" : "signed-out";
  } catch {
    return "no-answer";
  } finally {
    clearTimeout(timer);
  }
}
