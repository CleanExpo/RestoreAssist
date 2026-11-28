"use client";

/**
 * RA-8667: one pack's verdict from GET /api/addons/catalog, for a screen that
 * keeps its own purchase flow (the Team page seat panel). The verdict is the
 * server's (addonAccess); this hook only reads it. Until it arrives, after a
 * failed load, or when the reply has no verdict for the pack, it returns null,
 * and the screen offers no control.
 *
 * A verdict belongs to the account it was fetched for, the same rule the card
 * deck keeps by keying its content to the signed-in account. When the account
 * changes, the old verdict is not returned (null at once), a late reply for
 * the old account is dropped, and the new account's verdict is fetched. With
 * no signed-in account nothing is fetched.
 *
 * Call it only inside BillingGate, so the iOS app loads nothing.
 */

import { useEffect, useState } from "react";
import { useSession } from "next-auth/react";
import type { AddonAccess } from "@/lib/billing/addon-access";
import type { CatalogResponse } from "./AddonCardDeck";

export function useAddonVerdict(sku: string): AddonAccess | null {
  const accountId = useSession().data?.user?.id ?? null;
  const key = accountId ? `${accountId}:${sku}` : null;
  const [held, setHeld] = useState<{ key: string; verdict: AddonAccess | null } | null>(
    null,
  );
  useEffect(() => {
    if (!key) return;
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
        if (live) setHeld({ key, verdict });
      });
    return () => {
      live = false;
    };
  }, [key, sku]);
  return held && held.key === key ? held.verdict : null;
}
