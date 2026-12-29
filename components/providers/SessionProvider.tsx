"use client";

import { SessionContext, SessionProvider as NextAuthSessionProvider, useSession } from "next-auth/react";
import type { Session } from "next-auth";
import { ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { askWhoIsSignedIn } from "@/lib/auth/session-answer";

/** After this long with no answer, next-auth's own reading applies: signed out. */
const KEEP_WITHOUT_ANSWER_MS = 12 * 60 * 60 * 1000;
const ASK_AGAIN_MS = 30 * 1000;

/**
 * next-auth asks who is signed in each time the page comes back to the front and
 * reads a failed answer as "nobody", which signed technicians out in basements
 * (RA-9325). Here that one question is asked by us and a failed answer changes
 * nothing. Everything else, and every real answer, works as next-auth does it.
 */
function AskOnReturn({ children }: { children: ReactNode }) {
  const library = useSession();
  // Our newer answer, and the next-auth session it is newer than. Once next-auth
  // has a different one (a sign-in, a sign-out, an update) ours no longer counts.
  const [newer, setNewer] = useState<{ than: Session | null; session: Session | null } | null>(null);
  const session = newer && newer.than === library.data ? newer.session : library.data;
  const held = useRef({ library: library.data, session });
  held.current = { library: library.data, session };
  const answeredAt = useRef(0);

  useEffect(() => {
    if (library.data) answeredAt.current = Date.now();
  }, [library.data]);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let latest = 0;
    let unanswered = false;
    const ask = async (cameBack = false) => {
      clearTimeout(timer);
      const { library: than, session: before } = held.current;
      if (!before) return;
      const mine = ++latest;
      const answer = await askWhoIsSignedIn();
      if (mine !== latest) return;
      unanswered = answer.kind === "no-answer";
      if (answer.kind === "no-answer") {
        // Only on coming back to the page, never under someone who is typing.
        if (cameBack && Date.now() - answeredAt.current >= KEEP_WITHOUT_ANSWER_MS) {
          setNewer({ than, session: null });
        } else {
          timer = setTimeout(() => void ask(), ASK_AGAIN_MS);
        }
        return;
      }
      answeredAt.current = Date.now();
      const after = answer.kind === "named" ? answer.session : null;
      if (JSON.stringify(after?.user) !== JSON.stringify(before.user)) setNewer({ than, session: after });
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") void ask(true);
    };
    const onOnline = () => {
      if (unanswered) void ask();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onOnline);
    return () => {
      latest = -1;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onOnline);
    };
  }, []);

  const value = useMemo(() => {
    if (session === library.data) return library;
    return { ...library, data: session, status: session ? "authenticated" : "unauthenticated" };
  }, [library, session]) as typeof library;

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export default function SessionProvider({ children }: { children: ReactNode }) {
  return (
    <NextAuthSessionProvider refetchOnWindowFocus={false}>
      <AskOnReturn>{children}</AskOnReturn>
    </NextAuthSessionProvider>
  );
}
