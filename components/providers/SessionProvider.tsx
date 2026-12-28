"use client";

import {
  SessionContext,
  SessionProvider as NextAuthSessionProvider,
  getCsrfToken,
} from "next-auth/react";
import type { Session } from "next-auth";
import { ReactNode, useContext, useEffect, useMemo, useRef, useState } from "react";
import { askWhoIsSignedIn, type SessionAnswer } from "@/lib/auth/session-answer";
import { accountNamedAt, noteAccountNamed } from "@/lib/auth/session-freshness";
import {
  ACCOUNT_REFUSED_EVENT,
  SESSION_ENDED_EVENT,
  clearOfflineContext,
  endOfflineSession,
  getOfflineOwner,
  refreshOfflineOwner,
  renewOfflineOwner,
  setOfflineSession,
} from "@/lib/offline/account-boundary";
import { forgetDeviceIdentity } from "@/lib/offline/device-identity";

interface SessionProviderProps {
  children: ReactNode;
}

/** How often to ask again while the last question went unanswered. */
const ASK_AGAIN_MS = 30_000;
/** How long to leave it when the two account checks disagree. */
const REFUSED_WAIT_MS = 5 * 60_000;
/** A page left open with signal asks this often, so its 12 hours don't run out. */
const RENEW_MS = 60 * 60_000;
/** The localStorage key next-auth's tabs talk to each other through. */
const TAB_MESSAGE_KEY = "nextauth.message";

type Held = {
  status: "loading" | "authenticated" | "unauthenticated";
  data: Session | null;
  /** False while the server's last word is not known. */
  confirmed: boolean;
};

const LOADING: Held = { status: "loading", data: null, confirmed: false };

/**
 * Whether the server now puts this person in another business. While it can't look
 * the business up (`organizationScopeVerified` false) it hasn't said so.
 */
const movedBusiness = (before: Session, now: Session) =>
  now.user.organizationScopeVerified !== false &&
  (before.user.organizationId ?? null) !== (now.user.organizationId ?? null);

function tellOtherTabs() {
  try {
    localStorage.setItem(
      TAB_MESSAGE_KEY,
      JSON.stringify({
        event: "session",
        data: { trigger: "getSession" },
        timestamp: Math.floor(Date.now() / 1000),
      }),
    );
  } catch {
    /* storage can be disabled */
  }
}

/**
 * Who is signed in, as this page knows it. Plain object, no React: `publish`
 * hands each change to the provider.
 */
function createSessionKeeper(publish: (held: Held) => void) {
  let held: Held = LOADING;
  // Bumped when the page learns something newer than any question already out,
  // so a late answer can't bring back an account that has gone.
  let generation = 0;
  let running: Promise<void> | null = null;
  let askAgain = false;
  // Another check refused the account on screen. Keep it only if the server
  // still names it.
  let doubted = false;
  let firstRefusalAt = -Infinity;
  // Only meaningful while the two checks disagree.
  let refusedAt = Infinity;
  // Set as the page goes away: a late answer must not touch the next one.
  let disposed = false;

  const set = (next: Partial<Held>) => {
    held = { ...held, ...next };
    publish(held);
  };

  /** Take the account off the screen now, whatever the server says next. */
  const hide = (confirmed: boolean) => {
    if (held.data) endOfflineSession();
    noteAccountNamed(null);
    set({ status: "unauthenticated", data: null, confirmed });
  };

  const apply = (answer: SessionAnswer) => {
    if (answer.kind === "no-answer") {
      // Keep whoever was there. With nobody there, there is nothing to show yet.
      if (doubted || !held.data) hide(false);
      else set({ confirmed: false });
      return;
    }
    doubted = false;
    // Newer than any other question still out, which must not undo it.
    generation++;
    if (answer.kind === "nobody") {
      // Signed out for certain: this device may no longer start work as them, and
      // the offline page, if it is open, has to look again.
      if (!held.data) {
        void forgetDeviceIdentity();
        clearOfflineContext(false);
      }
      hide(true);
      return;
    }
    const { session } = answer;
    const before = held.data;
    if (before && before.user.id !== session.user.id) endOfflineSession();
    else if (before && movedBusiness(before, session)) {
      // Same person, another business: what the device holds is for the old one
      // until the server verifies the new one.
      void forgetDeviceIdentity();
      clearOfflineContext(false);
    }
    noteAccountNamed();
    if (session.user.organizationScopeVerified !== false) {
      renewOfflineOwner(session.user.id, session.user.organizationId ?? null);
    }
    // Two checks that disagree would otherwise ask each other for ever.
    if (before && !getOfflineOwner() && (refusedAt === Infinity || Date.now() - refusedAt >= REFUSED_WAIT_MS)) {
      refusedAt = Infinity;
      // Whatever took it away, the server has just named this account again.
      setOfflineSession(session.user.id);
      void refreshOfflineOwner();
    }
    set({ status: "authenticated", data: session, confirmed: true });
  };

  /** Ask the server. Asked again while asking, it asks once more afterwards. */
  const ask = (): Promise<void> => {
    if (running) {
      askAgain = true;
      return running;
    }
    running = (async () => {
      do {
        askAgain = false;
        const asked = generation;
        const answer = await askWhoIsSignedIn();
        if (disposed) return;
        if (asked === generation) apply(answer);
        // Too old to use, and perhaps the only word on it.
        else askAgain = true;
      } while (askAgain);
    })().finally(() => {
      running = null;
    });
    return running;
  };

  return {
    ask,
    hasAccount: () => held.data !== null,
    needsAnswer: () =>
      !held.confirmed ||
      (held.data !== null &&
        (Date.now() - refusedAt >= REFUSED_WAIT_MS || Date.now() - (accountNamedAt() ?? 0) >= RENEW_MS)),
    dispose() {
      disposed = true;
    },
    /** A sign-out on this page that reached the server. */
    ended() {
      generation++;
      hide(false);
      void ask();
    },
    /**
     * Another tab says it signed out. next-auth says so even when the server
     * refused, so with a form open the server is asked before it is taken away.
     * With no answer it goes: they did ask to leave.
     */
    endedElsewhere() {
      generation++;
      if (held.data) doubted = true;
      else endOfflineSession();
      void ask();
    },
    /** The server refused this account to another part of the app. */
    refused(named: boolean) {
      if (!held.data) return;
      generation++;
      doubted = true;
      // The first refusal may be put right at once; a second waits its turn.
      if (Date.now() - firstRefusalAt < ASK_AGAIN_MS) refusedAt = Date.now();
      else firstRefusalAt = Date.now();
      // It named somebody else, so this is not their screen any more.
      if (named) hide(false);
      void ask();
    },
    /**
     * next-auth's own client saw somebody sign in. Its answer can be older than
     * ours, so it is a reason to ask and never the answer itself. Meanwhile the
     * page is "loading", so the dashboard doesn't send them back to sign in.
     */
    signedInHere(userId: string) {
      if (held.data && held.data.user.id !== userId) {
        // Somebody else signed in. The last person's page isn't theirs to see.
        generation++;
        endOfflineSession();
        set(LOADING);
      } else if (!held.data) set(LOADING);
      void ask();
    },
    async update(data?: unknown): Promise<Session | null> {
      if (!held.data) {
        await ask();
        return held.data;
      }
      const asked = ++generation;
      const answer = await askWhoIsSignedIn({
        csrfToken: await getCsrfToken(),
        data,
      });
      if (disposed) return null;
      const current = asked === generation;
      if (current) {
        apply(answer);
        if (answer.kind === "named") tellOtherTabs();
      }
      // Something newer was heard meanwhile, or nothing was heard at all.
      if (!current || answer.kind === "no-answer") void ask();
      // Never hand back an account the page has moved on from.
      if (!current) return held.data;
      return answer.kind === "named" ? answer.session : null;
    },
  };
}

/**
 * Keeps a signed-in person signed in until the server says otherwise (RA-9325).
 *
 * next-auth asks who is signed in each time the page comes back to the front, and
 * reads a failed answer as "nobody". With no signal, switching apps took the open
 * form away. So this asks instead, and only a real answer, a sign-out or another
 * account changes who is on screen.
 *
 * next-auth's provider stays mounted underneath for signIn(), which reads the
 * session through it. It is given no session and no focus check, so it asks
 * nothing else by itself.
 */
function KeepSessionUntilAnswered({ children }: SessionProviderProps) {
  const fromNextAuth = useContext(SessionContext)?.data?.user?.id ?? null;
  const [held, setHeld] = useState<Held>(LOADING);
  const keeperRef = useRef<ReturnType<typeof createSessionKeeper> | null>(null);

  useEffect(() => {
    let mounted = true;
    const keeper = createSessionKeeper((next) => {
      if (mounted) setHeld(next);
    });
    keeperRef.current = keeper;
    void keeper.ask();

    const visible = () => document.visibilityState === "visible";
    const onVisible = () => {
      if (visible() && (keeper.hasAccount() || keeper.needsAnswer())) void keeper.ask();
    };
    const onOnline = () => {
      if (keeper.needsAnswer()) void keeper.ask();
    };
    const timer = setInterval(() => {
      if (visible() && keeper.needsAnswer()) void keeper.ask();
    }, ASK_AGAIN_MS);
    // next-auth listens for the same message and would ask by itself, reading a
    // failed answer as "nobody" and a late one as a new sign-in. One reader: this
    // one hears it first and keeps it.
    const onStorage = (event: StorageEvent) => {
      if (event.key !== TAB_MESSAGE_KEY) return;
      event.stopImmediatePropagation();
      if (!event.newValue) return;
      let trigger: unknown;
      try {
        trigger = JSON.parse(event.newValue)?.data?.trigger;
      } catch {
        return;
      }
      if (trigger === "signout") keeper.endedElsewhere();
      else void keeper.ask();
    };
    const onEnded = () => keeper.ended();
    const onRefused = (event: Event) =>
      keeper.refused((event as CustomEvent<{ named: boolean }>).detail.named);

    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onOnline);
    window.addEventListener("storage", onStorage, true);
    window.addEventListener(SESSION_ENDED_EVENT, onEnded);
    window.addEventListener(ACCOUNT_REFUSED_EVENT, onRefused);
    return () => {
      mounted = false;
      keeper.dispose();
      keeperRef.current = null;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("storage", onStorage, true);
      window.removeEventListener(SESSION_ENDED_EVENT, onEnded);
      window.removeEventListener(ACCOUNT_REFUSED_EVENT, onRefused);
    };
  }, []);

  useEffect(() => {
    if (fromNextAuth) keeperRef.current?.signedInHere(fromNextAuth);
  }, [fromNextAuth]);

  const value = useMemo(() => {
    const update = async (data?: unknown) =>
      (await keeperRef.current?.update(data)) ?? null;
    return held.data
      ? { status: "authenticated" as const, data: held.data, update }
      : {
          status:
            held.status === "loading"
              ? ("loading" as const)
              : ("unauthenticated" as const),
          data: null,
          update,
        };
  }, [held]);

  return (
    <SessionContext.Provider value={value}>{children}</SessionContext.Provider>
  );
}

export default function SessionProvider({ children }: SessionProviderProps) {
  return (
    <NextAuthSessionProvider session={null} refetchOnWindowFocus={false}>
      <KeepSessionUntilAnswered>{children}</KeepSessionUntilAnswered>
    </NextAuthSessionProvider>
  );
}
