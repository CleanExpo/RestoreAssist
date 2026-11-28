"use client";

/**
 * RA-8667 review round 3: the one owner of "billing state belongs to one
 * signed-in account".
 *
 * Everything an offer holds (the verdict, a portal link, a blocked flag, a
 * message, lost Idempotency-Keys, a purchase in flight) belongs to the
 * account it was made for. Resetting those fields one at a time is how a
 * field gets missed: the verdict was reset on an account switch, but the seat
 * panel's portal link was not. So no offer resets its own fields. An offer
 * sits inside AccountScope, which remounts it whenever the signed-in account
 * changes, so every piece of its state starts fresh together.
 *
 * Async work started by an offer can still answer after that remount. Each
 * step after an await asks useStillCurrent() first: once the offer that
 * started the work is gone (account changed, or the page left), the reply
 * changes no state, calls no callback and redirects nowhere.
 *
 * useScopedAccountId and useStillCurrent throw outside AccountScope, so an
 * offer that skips the scope fails its tests instead of leaking state.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  type ReactNode,
} from "react";
import { useSession } from "next-auth/react";

const Scope = createContext<{ accountId: string | null } | null>(null);

export const OUTSIDE_SCOPE_MESSAGE =
  "Account billing state must sit inside AccountScope (components/addons/account-scope.tsx).";

/** Remounts its children whenever the signed-in account changes. */
export function AccountScope({ children }: { children: ReactNode }) {
  const accountId = useSession().data?.user?.id ?? null;
  const value = useMemo(() => ({ accountId }), [accountId]);
  return (
    <Scope.Provider key={accountId ?? "no-account"} value={value}>
      {children}
    </Scope.Provider>
  );
}

/** The scope's signed-in account id, or null while unknown or signed out. */
export function useScopedAccountId(): string | null {
  const scope = useContext(Scope);
  if (!scope) throw new Error(OUTSIDE_SCOPE_MESSAGE);
  return scope.accountId;
}

/**
 * Returns a stable function that answers true while the calling component is
 * mounted. Inside AccountScope, false means the account changed or the page
 * left, so async work must stop without touching state or the browser.
 */
export function useStillCurrent(): () => boolean {
  useScopedAccountId();
  const current = useRef(true);
  useEffect(() => {
    current.current = true;
    return () => {
      current.current = false;
    };
  }, []);
  return useCallback(() => current.current, []);
}
