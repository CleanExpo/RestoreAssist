import type { Session } from "next-auth";

/**
 * What the server says about who is signed in (RA-9325).
 *
 * next-auth's own client cannot tell "nobody is signed in" from "the question
 * never got an answer": it turns both into a null session. In a basement with no
 * signal that signs a technician out. This is the one reader that keeps them
 * apart, and it hands back the session it was given, so nobody has to ask twice.
 *
 *   "named"      the server named a user
 *   "nobody"     the server answered and named nobody. `ended` is true when it
 *                still sent a session, one that has expired in the app: nobody may
 *                be shown, but the browser has not been signed out
 *   "no-answer"  no signal, a server error, the service worker's offline reply,
 *                a page from something in between (a hotel Wi-Fi login), or JSON
 *                this route never sends
 */
export type SessionAnswer =
  | { kind: "named"; session: Session }
  | { kind: "nobody"; ended: boolean }
  | { kind: "no-answer" };

const NO_ANSWER: SessionAnswer = { kind: "no-answer" };

/** Give up on a connection that hangs rather than fails. */
const ANSWER_TIMEOUT_MS = 15_000;

/** Reads a session body. A user without an id is not somebody (lib/auth.ts). */
export function readSessionBody(body: unknown): SessionAnswer {
  if (body === null) return { kind: "nobody", ended: false };
  if (typeof body !== "object" || Array.isArray(body)) return NO_ANSWER;
  const { user, expires } = body as { user?: { id?: unknown }; expires?: unknown };
  if (user && typeof user.id === "string" && user.id && typeof expires === "string") {
    return { kind: "named", session: body as Session };
  }
  // `{}` for nobody, or `expires` alone once a session is revoked or past its
  // lifetime.
  return Object.entries(body).every(
    ([key, value]) => key === "expires" && typeof value === "string",
  )
    ? { kind: "nobody", ended: typeof expires === "string" }
    : NO_ANSWER;
}

/** `update` is the body of a session update; without it this only asks. */
export async function askWhoIsSignedIn(update?: {
  csrfToken: string | undefined;
  data: unknown;
}): Promise<SessionAnswer> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ANSWER_TIMEOUT_MS);
  try {
    const response = await fetch("/api/auth/session", {
      credentials: "same-origin",
      cache: "no-store",
      signal: controller.signal,
      ...(update
        ? {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(update),
          }
        : {}),
    });
    if (response.status !== 200) return NO_ANSWER;
    return readSessionBody(await response.json());
  } catch {
    return NO_ANSWER;
  } finally {
    clearTimeout(timer);
  }
}
