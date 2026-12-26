"use client";

import {
  SessionContext,
  SessionProvider as NextAuthSessionProvider,
} from "next-auth/react";
import type { Session } from "next-auth";
import { ReactNode, useContext, useEffect, useMemo, useState } from "react";
import { askWhoIsSignedIn } from "@/lib/auth/session-answer";

interface SessionProviderProps {
  children: ReactNode;
}

/** How often to ask again while the last question went unanswered. */
const ASK_AGAIN_MS = 30_000;

/**
 * Makes next-auth read the session again. It ignores focus and update() once its
 * session is null, but it always listens for the storage event another tab sends,
 * so this sends itself that one. Pinned by the tests, which run the real library.
 */
function makeNextAuthReadAgain() {
  window.dispatchEvent(
    new StorageEvent("storage", {
      key: "nextauth.message",
      newValue: JSON.stringify({
        event: "session",
        data: { trigger: "getSession" },
        timestamp: Math.floor(Date.now() / 1000),
      }),
    }),
  );
}

/**
 * Keeps a signed-in person signed in until the server says otherwise (RA-9325).
 *
 * next-auth asks who is signed in each time the page comes back to the front, and
 * reads a failed answer as "nobody". With no signal, switching apps took the open
 * form away. So when a session that was there disappears, this keeps showing it
 * and asks the server itself. Only a real "nobody" answer signs the person out.
 */
function KeepSessionUntilAnswered({ children }: SessionProviderProps) {
  const current = useContext(SessionContext);
  const [lastSession, setLastSession] = useState<Session | null>(null);

  const liveSession = current?.status === "authenticated" ? current.data : null;
  if (liveSession && liveSession !== lastSession) setLastSession(liveSession);

  const unconfirmed =
    current?.status === "unauthenticated" && lastSession !== null;

  useEffect(() => {
    if (!unconfirmed) return;
    let stopped = false;
    let asking = false;
    const ask = async () => {
      if (asking) return;
      asking = true;
      const answer = await askWhoIsSignedIn();
      asking = false;
      if (stopped) return;
      if (answer === "signed-out") setLastSession(null);
      if (answer === "signed-in") makeNextAuthReadAgain();
    };
    const askWhenVisible = () => {
      if (document.visibilityState === "visible") void ask();
    };
    void ask();
    const timer = setInterval(askWhenVisible, ASK_AGAIN_MS);
    window.addEventListener("online", ask);
    document.addEventListener("visibilitychange", askWhenVisible);
    return () => {
      stopped = true;
      clearInterval(timer);
      window.removeEventListener("online", ask);
      document.removeEventListener("visibilitychange", askWhenVisible);
    };
  }, [unconfirmed]);

  const value = useMemo(
    () =>
      current && unconfirmed && lastSession
        ? {
            status: "authenticated" as const,
            data: lastSession,
            update: current.update,
          }
        : current,
    [current, unconfirmed, lastSession],
  );

  return (
    <SessionContext.Provider value={value}>{children}</SessionContext.Provider>
  );
}

export default function SessionProvider({ children }: SessionProviderProps) {
  return (
    <NextAuthSessionProvider>
      <KeepSessionUntilAnswered>{children}</KeepSessionUntilAnswered>
    </NextAuthSessionProvider>
  );
}
