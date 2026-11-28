"use client";

/**
 * RA-8667: one pack's verdict from GET /api/addons/catalog, for a screen that
 * keeps its own purchase flow (the Team page seat panel). The verdict is the
 * server's (addonAccess); this hook only reads it. Until it arrives, after a
 * failed load, or when the reply has no verdict for the pack, it returns null,
 * and the screen offers no control.
 *
 * Call it only inside BillingGate, so the iOS app loads nothing.
 */

import { useEffect, useState } from "react";
import type { AddonAccess } from "@/lib/billing/addon-access";
import type { CatalogResponse } from "./AddonCardDeck";

export function useAddonVerdict(sku: string): AddonAccess | null {
  const [verdict, setVerdict] = useState<AddonAccess | null>(null);
  useEffect(() => {
    let live = true;
    fetch("/api/addons/catalog")
      .then(async (r) => {
        if (!r.ok) return null;
        const data = (await r.json()) as Partial<CatalogResponse> | null;
        const listed = data?.addons?.some((a) => a.sku === sku) === true;
        return listed ? (data?.access?.[sku] ?? null) : null;
      })
      .catch(() => null)
      .then((v) => {
        if (live) setVerdict(v);
      });
    return () => {
      live = false;
    };
  }, [sku]);
  return verdict;
}
