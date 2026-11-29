"use client";

/**
 * RA-8667 item 2, "Preview as customer": the switch and the banner, for
 * RestoreAssist platform support staff only (founder order, RA-8665: no
 * founder control on any other account).
 *
 * It is drawn only when all of these agree:
 *   - the dashboard layout rendered it for this account (PLATFORM_SUPPORT_USER_IDS,
 *     on the server);
 *   - the account signed in now is that same account (AccountScope), so a page
 *     kept open across an account switch shows nothing;
 *   - the catalogue reply carries `previewSwitch`, which the server sends to
 *     platform support staff only.
 *
 * It decides nothing about packs. It reads and sets one thing, whether the
 * preview is on, and every card's verdict still comes from the catalogue.
 *
 * While the preview is on the banner is on every dashboard page. The switch
 * that turns it on is on the Add-Ons page only. After any change every open
 * page loads again (PREVIEW_CHANNEL tells the other tabs), so no screen keeps
 * verdicts from the other state. Nothing is drawn or loaded in the iOS app.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import BillingGate from "@/components/capacitor/BillingGate";
import { Button } from "@/components/ui/button";
import type { CatalogResponse } from "./AddonCardDeck";
import { useScopedAccountId, useStillCurrent } from "./account-scope";

export const PREVIEW_BANNER_TEXT =
  "Customer preview is on. You see the add-on offers as a business owner with no packs. Nothing can be bought or changed until you turn it off.";
export const PREVIEW_OFF_TEXT =
  "Support staff only: see the add-on offers as a business owner with no packs sees them.";
export const PREVIEW_UNKNOWN_TEXT =
  "Support staff only: we could not check whether the customer preview is on. Refresh the page to try again.";
export const PREVIEW_SWITCH_FAILED_TEXT =
  "The preview could not be changed. Please try again.";

const SWITCH_PATH = "/dashboard/addons";

/**
 * Tells every open tab that the preview was switched. Each one loads again, so
 * its cards and its banner never hold answers from the two sides of a change.
 * The cookie is already set when the message goes out.
 */
export const PREVIEW_CHANNEL = "ra-addon-preview";

/** off/on: the server's answer. unknown: the answer could not be read. */
type State = "checking" | "none" | "unknown" | "off" | "on";

export function AddonPreviewControl({ operatorId }: { operatorId: string }) {
  return (
    <BillingGate fallback={null}>
      <PreviewControl operatorId={operatorId} />
    </BillingGate>
  );
}

function PreviewControl({ operatorId }: { operatorId: string }) {
  const isOperator = useScopedAccountId() === operatorId;
  const pathname = usePathname();
  const stillCurrent = useStillCurrent();
  const [state, setState] = useState<State>("checking");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  // What the server said when this page's cards were loaded.
  const loadedOn = useRef<boolean | null>(null);
  const channel = useRef<BroadcastChannel | null>(null);

  const check = useCallback(async () => {
    let next: State = "unknown";
    try {
      const res = await fetch("/api/addons/catalog", { cache: "no-store" });
      if (res.ok) {
        const data = (await res.json()) as Partial<CatalogResponse> | null;
        const on = data?.previewSwitch?.on;
        next = typeof on !== "boolean" ? "none" : on ? "on" : "off";
      }
    } catch {
      next = "unknown";
    }
    if (!stillCurrent()) return;
    if (next === "on" || next === "off" || next === "none") {
      const on = next === "on";
      // Changed since the cards loaded: in another tab, or the two hours ended.
      if (loadedOn.current !== null && loadedOn.current !== on) {
        window.location.reload();
        return;
      }
      loadedOn.current = on;
    }
    setState(next);
  }, [stillCurrent]);

  useEffect(() => {
    if (!isOperator) return;
    void check();
  }, [isOperator, pathname, check]);

  useEffect(() => {
    if (typeof BroadcastChannel === "undefined") return;
    const opened = new BroadcastChannel(PREVIEW_CHANNEL);
    opened.onmessage = () => window.location.reload();
    channel.current = opened;
    return () => {
      channel.current = null;
      opened.close();
    };
  }, []);

  useEffect(() => {
    if (!isOperator) return;
    const onVisible = () => {
      if (document.visibilityState === "visible") void check();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [isOperator, check]);

  async function turn(on: boolean) {
    setBusy(true);
    setFailed(false);
    try {
      const res = await fetch("/api/addons/catalog", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ on }),
      });
      if (res.ok) channel.current?.postMessage("switched");
      if (!stillCurrent()) return;
      if (res.ok) {
        window.location.reload();
        return;
      }
    } catch {
      if (!stillCurrent()) return;
    }
    setFailed(true);
    setBusy(false);
  }

  if (!isOperator || state === "checking" || state === "none") return null;
  // With the preview off, the switch is on the Add-Ons page only.
  if (state === "off" && pathname !== SWITCH_PATH) return null;

  const text =
    state === "on"
      ? PREVIEW_BANNER_TEXT
      : state === "off"
        ? PREVIEW_OFF_TEXT
        : PREVIEW_UNKNOWN_TEXT;

  return (
    <section
      aria-label="Customer preview"
      data-testid="addon-preview-control"
      className={
        state === "on"
          ? // Directly under the sticky top bar (3.5rem), however far the page is scrolled.
            "sticky top-14 z-20 flex flex-col gap-2 border-b-2 border-brand-bronze bg-white px-3 py-2 sm:flex-row sm:items-center sm:justify-between sm:px-4 md:px-6 dark:bg-slate-900"
          : "flex flex-col gap-2 border-b border-brand-navy/15 bg-white px-3 py-2 sm:flex-row sm:items-center sm:justify-between sm:px-4 md:px-6 dark:bg-slate-900"
      }
    >
      <p className="text-sm font-medium text-brand-navy dark:text-slate-100">{text}</p>
      <div className="flex shrink-0 flex-col gap-2 sm:items-end">
        {state !== "off" ? (
          <Button type="button" disabled={busy} onClick={() => void turn(false)}>
            Turn preview off
          </Button>
        ) : (
          <Button type="button" disabled={busy} onClick={() => void turn(true)}>
            Preview as customer
          </Button>
        )}
        {failed ? (
          <p role="alert" className="text-xs text-brand-navy dark:text-slate-100">
            {PREVIEW_SWITCH_FAILED_TEXT}
          </p>
        ) : null}
      </div>
    </section>
  );
}
