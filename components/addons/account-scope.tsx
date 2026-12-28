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
  useState,
  type ReactNode,
} from "react";
import { usePathname } from "next/navigation";
import { useSession } from "next-auth/react";
import { reloadForAccount } from "@/lib/auth/reload-for-account";
import { useNamedTooLongAgo } from "@/lib/auth/session-freshness";
import { setPageBusiness } from "@/lib/offline/account-boundary";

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

/** Who the server fetched this page's content for. */
export interface FetchedFor {
  userId: string;
  /** Undefined when the server couldn't look the business up. */
  organizationId?: string | null;
}

function PageNotice({ children }: { children: ReactNode }) {
  return (
    <div role="status" className="m-4 rounded-lg border border-amber-500/40 bg-amber-500/10 p-4 text-sm">
      <p>{children}</p>
      <button type="button" onClick={() => window.location.reload()} className="mt-3 rounded border px-3 py-2">
        Open the page again
      </button>
    </div>
  );
}

/**
 * RA-9325 - an AccountScope around content the SERVER fetched. A page now stays
 * open with no signal and can reconnect as somebody else, and remounting clears
 * only what the browser holds: the fetched content would still be the last
 * person's.
 *   - somebody else: shows none of it, and fetches the page again
 *   - the same person in another business: this page stays, so nothing typed is
 *     lost, and its readings are filed under its own business. Any move to
 *     another page fetches it afresh
 *   - not named by the server for 12 hours: out of sight, but kept
 */
export function AccountPageScope({ fetchedFor, children }: { fetchedFor: FetchedFor | null; children: ReactNode }) {
  const user = useSession().data?.user;
  const tooLongAgo = useNamedTooLongAgo();
  const path = usePathname() ?? "";
  const [movedAt, setMovedAt] = useState<string | null>(null);

  const accountId = user?.id ?? null;
  const business = user?.organizationId ?? null;
  const otherPerson = fetchedFor !== null && accountId !== null && accountId !== fetchedFor.userId;
  const otherBusiness =
    !otherPerson &&
    accountId !== null &&
    user?.organizationScopeVerified !== false &&
    fetchedFor?.organizationId !== undefined &&
    fetchedFor.organizationId !== business;
  if (otherBusiness && movedAt === null) setMovedAt(path);
  if (!otherBusiness && movedAt !== null && accountId !== null) setMovedAt(null);
  const leftThePage = otherBusiness && movedAt !== null && movedAt !== path;
  const fetchAgain = otherPerson || leftThePage;

  const pageBusiness = fetchedFor?.organizationId;
  useEffect(() => {
    setPageBusiness(pageBusiness);
    return () => setPageBusiness(undefined);
  }, [pageBusiness]);
  useEffect(() => {
    if (fetchAgain) reloadForAccount(`${accountId}:${business}`);
  }, [fetchAgain, accountId, business]);

  if (fetchAgain) return <PageNotice>The signed-in account has changed. Opening this page again.</PageNotice>;
  return (
    <>
      {otherBusiness && (
        <PageNotice>
          You have moved to another business. This page is for the one before. Finish and save here first, then open it again.
        </PageNotice>
      )}
      {tooLongAgo && (
        <PageNotice>
          This device has not reached the server for 12 hours. Reconnect to carry on. Anything you typed is still here.
        </PageNotice>
      )}
      <div hidden={tooLongAgo} className={tooLongAgo ? undefined : "contents"}>
        <AccountScope>{children}</AccountScope>
      </div>
    </>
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
