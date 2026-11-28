"use client";

/**
 * RA-8667: one pack's verdict from GET /api/addons/catalog, for a screen that
 * keeps its own purchase flow (the Team page seat panel). The verdict is the
 * server's (addonAccess); this hook only reads it. Until it arrives, after a
 * failed load, or when the reply has no verdict for the pack, it returns null,
 * and the screen offers no control.
 *
 * A verdict belongs to the account it was fetched for. That rule has one
 * owner, AccountScope (account-scope.tsx): it remounts the caller when the
 * account changes, so the old verdict goes with the old mount and a late
 * reply for it is dropped. This hook throws outside AccountScope. With no
 * signed-in account nothing is fetched.
 *
 * Call it only inside BillingGate, so the iOS app loads nothing.
 */

import { useEffect, useState } from "react";
import type { AddonAccess } from "@/lib/billing/addon-access";
import type { CatalogResponse } from "./AddonCardDeck";
import { useScopedAccountId } from "./account-scope";

export function useAddonVerdict(sku: string): AddonAccess | null {
  const accountId = useScopedAccountId();
  const [held, setHeld] = useState<{ sku: string; verdict: AddonAccess | null } | null>(
    null,
  );
  useEffect(() => {
    if (!accountId) return;
    // Dropped when this mount ends or the pack changes before the reply.
    let live = true;
    fetch("/api/addons/catalog")
      .then(async (r) => {
        if (!r.ok) return null;
        const data = (await r.json()) as Partial<CatalogResponse> | null;
        const listed = data?.addons?.some((a) => a.sku === sku) === true;
        return listed ? (data?.access?.[sku] ?? null) : null;
      })
      .catch(() => null)
      .then((verdict) => {
        if (live) setHeld({ sku, verdict });
      });
    return () => {
      live = false;
    };
  }, [accountId, sku]);
  return held && held.sku === sku ? held.verdict : null;
}
