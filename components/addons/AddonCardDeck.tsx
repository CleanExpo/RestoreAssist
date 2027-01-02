"use client";

/**
 * RA-8271 — the Field Add-Ons deck: every optional pack shown as a playing
 * card. Used by the setup wizard's Field Add-Ons step and by the Field
 * Add-Ons page, so a pack looks and behaves the same in both places.
 *
 * Prices, names and descriptions come from GET /api/addons/catalog, which
 * reads the billing registry. Nothing about a pack is typed here except its
 * card mark. Buying goes through POST /api/addons/checkout, and every reply is
 * read by the shared `parseCheckoutReply`, so a refusal shows the server's
 * reason instead of a guess.
 */

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { AccountScope, useScopedAccountId, useStillCurrent } from "./account-scope";
import Link from "next/link";
import { cn } from "@/lib/utils";
import {
  isFinalCheckoutAnswer,
  parseCheckoutReply,
} from "@/lib/billing/checkout-return";
import type { SeatLock } from "@/lib/billing/technician-seats";
import BillingGate from "@/components/capacitor/BillingGate";
import {
  ADDON_LABEL_TEXT,
  PREVIEW_CONTROL_LABEL,
  PREVIEW_CONTROL_NOTICE,
  addonControl,
  billingAudience,
  offerInContext,
  type AddonAccess,
  type AddonLabel,
  type BillingAudience,
} from "@/lib/billing/addon-access";

export interface CatalogAddon {
  sku: string;
  name: string;
  description: string;
  amount: number;
  currency: string;
  interval: "month" | "year";
  perSeat: boolean;
}

/** What the catalogue sends: TechnicianSeatUsage (lib/billing/technician-seats.ts). */
export interface SeatUse {
  purchased: number;
  /** The free trial seat: 1 while it is open to this business. */
  free?: number;
  /** Technician members plus live technician invites. */
  used: number;
  /** On a current trial every technician fits (lib/billing/trial-full-plan.ts). */
  unlimited?: boolean;
  /** How many seats the next order is for: what the button says and sends. */
  buy?: number;
  /** Why technicians can't work, when they can't. */
  locked?: SeatLock | null;
}

/**
 * RA-8699: the one owner of the seat line, for the card and the in-context
 * offer. The free trial seat is a seat the business holds. `used` can pass the
 * seats held (a trial seat that ended, or technicians from before seats were
 * enforced); then the line says how many seats are needed, never "1 of 0".
 */
export function seatUseLine({ purchased, free = 0, used, unlimited, locked }: SeatUse): string {
  if (unlimited) {
    return `${used} technician${used === 1 ? "" : "s"}, unlimited seats free during your trial`;
  }
  const held = purchased + free;
  const needed = used - held;
  if (held === 0 && needed > 0) {
    const unpaid = locked === "not_paid" ? " If your card was declined, pay the invoice in Subscription settings." : "";
    return `No seats held, ${needed} seat${needed === 1 ? "" : "s"} needed${unpaid && "."}${unpaid}`;
  }
  const trial =
    free === 0
      ? ""
      : purchased === 0
        ? " (free trial seat)"
        : " (1 is the free trial seat)";
  const more = needed > 0 ? `, ${needed} more needed` : "";
  return `${Math.min(used, held)} of ${held} seat${held === 1 ? "" : "s"} in use${trial}${more}`;
}

export interface CatalogResponse {
  addons: CatalogAddon[];
  owned: string[];
  technicianSeats?: SeatUse | null;
  /** RA-8466: label and allowed action per pack, decided on the server. */
  access?: Record<string, AddonAccess>;
  /**
   * RA-8667 item 2: sent to platform support staff only. Whether "Preview as
   * customer" is on for them (components/addons/AddonPreviewControl.tsx).
   */
  previewSwitch?: { on: boolean };
}

/** RA-8665: shown on a card when the server sent no verdict for it. */
export const NO_VERDICT_REASON =
  "We could not check this pack for your account. Refresh the page to try again.";

/**
 * The card's access. The server decides it (addonAccess, through the
 * catalogue), with the same rules and helpers checkout uses. It is the only
 * judge of which control a card may offer.
 *
 * RA-8665: with no verdict from the server the card offers no control, for
 * every role. The screen never makes up its own rule, so it can never offer a
 * button that checkout would refuse.
 */
export function cardAccess(
  data: Pick<CatalogResponse, "access">,
  sku: string,
  isOwned: boolean,
): AddonAccess {
  return (
    data.access?.[sku] ?? {
      // No verdict means no claim: not "Optional, paid", which would be
      // wrong for a pack the business already has free or included.
      label: "unknown",
      holding: isOwned ? "paid" : "none",
      action: "none",
      reason: NO_VERDICT_REASON,
    }
  );
}

/**
 * RA-8665: the line above the cards, read from the card states the deck
 * draws: the same cardAccess for each drawn pack, then the shared
 * billingAudience rule. So the line can only offer what a drawn card offers.
 * No verdicts, or verdicts only for packs not drawn, give null and no line.
 * The reply carries no separate audience field for the screen to trust.
 */
export function introAudience(
  addons: Pick<CatalogAddon, "sku">[],
  access: CatalogResponse["access"],
  owned: ReadonlySet<string>,
): BillingAudience | null {
  const drawn: Record<string, AddonAccess> = {};
  for (const a of addons) drawn[a.sku] = cardAccess({ access }, a.sku, owned.has(a.sku));
  return billingAudience(drawn);
}

export type AddonReturnTarget = "setup" | "addons";

/** Where an owner chooses or manages the plan. Reachable during setup too. */
export const PLAN_PAGE_HREF = "/dashboard/subscription";

/**
 * Shown when checkout refuses because the plan is not active yet (for example
 * on the free trial). Plain words, and it says what to do next.
 */
export const PLAN_REQUIRED_MESSAGE =
  "Packs start once your plan is active. Choose a plan, then add this pack from Add-Ons in the side panel.";

/**
 * RA-8665: the billing terms shown with the packs, in one place, so the
 * dashboard home and the Add-Ons page cannot drift apart.
 */
export const ADDON_PRICE_TERMS =
  "Prices are GST inclusive. Each pack is a separate subscription you can cancel any time from Subscription settings.";

/**
 * RA-8667: the short terms line under every pack price, on a card, an offer
 * on another screen, or the Team page seat panel. One home, so no screen
 * drops "cancel any time".
 */
export function addonTermsLine(currency: string): string {
  return `${currency}, GST inclusive, cancel any time`;
}

/**
 * Shown when the request may have reached the server but no answer came back
 * (connection dropped), or the server says the same request is still being
 * worked on. The purchase may or may not have happened, so this never says
 * "nothing was bought". Pressing again resends the SAME Idempotency-Key, which
 * the server answers with the first request's result instead of buying twice.
 */
export const PURCHASE_UNCONFIRMED_MESSAGE =
  "We couldn't confirm whether this went through. Wait a moment, then press the button again to check. It will not charge you twice.";

/**
 * What the iOS app shows instead of the deck (App Review 3.1.1): no prices,
 * no buttons and no links to an outside purchase.
 */
export const IOS_ADDONS_MESSAGE =
  "Field Add-Ons are managed by your workspace administrator.";

/**
 * Geometric card marks. Every character sits outside the ranges
 * scripts/check-no-emoji.mjs rejects (U+2600-27BF, U+2B00-2BFF and the
 * emoji planes).
 */
const CARD_MARKS: Record<string, string> = {
  VOICE: "◈",
  BOOKKEEPING: "◇",
  PAYMENTS: "▭",
  CLIENT_COMMS: "◉",
  FLOORPLAN_UNDERLAY: "▣",
  SERVICE_CRM: "⌸",
  TECHNICIAN_SEATS: "⊕",
  CLIENT_EDUCATION: "◎",
  AI_COPILOT: "◬",
};

export function cardMark(sku: string, name: string): string {
  return CARD_MARKS[sku] ?? (name.trim().charAt(0).toUpperCase() || "A");
}

function formatPrice(addon: CatalogAddon): string {
  // The packs are billed in the registry's currency (AUD today), so the
  // amount is shown in that currency rather than the viewer's.
  const money = new Intl.NumberFormat("en-AU", {
    style: "currency",
    currency: addon.currency,
  }).format(addon.amount);
  const period = addon.interval === "year" ? "a year" : "a month";
  return addon.perSeat ? `${money} ${period} per seat` : `${money} ${period}`;
}

// RA-8272: isFinalCheckoutAnswer moved to lib/billing/checkout-return.ts so
// the Team page seat panel and the floor-plan upgrade button share it.
export { isFinalCheckoutAnswer };

/**
 * Review round 5: a pack's Idempotency-Key must outlive the component. The
 * setup wizard unmounts this deck on Next/Back, and a page can reload, while
 * an earlier press's outcome is still unknown; a fresh key would let the next
 * press buy again. Keys live in localStorage per pack (an in-memory map when
 * storage is unavailable) and are cleared only on a final answer.
 *
 * Review round 8: stored per signed-in account AND pack ("slot"). The server
 * scopes every key to the user (withIdempotency(request, userId)), so each
 * account's unresolved key must survive another account using this browser;
 * a shared per-pack entry let account B's answer clear account A's key.
 * Review round 7: an entry never expires on the client. The server replays a
 * completed reply for 24 hours after completion, so dropping a key on age
 * could buy twice; once the server's record has expired, reusing the old key
 * runs the request once, exactly as a new key would. Reuse is never worse.
 *
 * Review round 6: each press stamps the entry with its own `attempt` id, and
 * a press clears the entry only while the stamp is still its own. A press
 * that outlived its deck (unmounted mid-request) can otherwise answer late
 * and clear a key that a newer, still-unresolved press with the same key
 * needs; the next press would then mint a new key and could buy again.
 */
type PendingKey = {
  key: string;
  unresolved: boolean;
  attempt: string;
  /**
   * RA-8271: the seat count sent with this key. Kept with the key because the
   * server refuses a reused key whose body differs, so every retry must send
   * the count of the first press, not a re-read one.
   */
  expectedSeats?: number;
  /** How many seats the button said the business would then have. Kept as above. */
  seatTotal?: number;
  /** The seats in use that the page showed. Kept as above. */
  expectedUsed?: number;
  /**
   * RA-8466: where the checkout returns. Kept with the key for the same
   * reason as the seat count: a retry must resend the first press's body.
   */
  returnTo?: AddonReturnTarget;
};

/** How many seats an order adds. One sent without a total was for one. */
function seatsAdded({ seatTotal, expectedSeats = 0 }: PendingKey): number {
  return seatTotal === undefined ? 1 : seatTotal - expectedSeats;
}

const SEAT_ORDER_CHANGED_MESSAGE =
  "Your seat order changed in another tab. Check the number on the button, then press it again.";

const PENDING_KEY_PREFIX = "restoreassist:addon-checkout-key:";
// When a storage write or removal fails, memory is the authority for that slot
// for the rest of the page's life (review round 10): an older readable storage
// entry must not shadow it. null means "cleared here; ignore storage".
const memoryPendingKeys = new Map<string, PendingKey | null>();

function readPendingKey(slot: string): PendingKey | null {
  let entry: unknown;
  if (memoryPendingKeys.has(slot)) {
    entry = memoryPendingKeys.get(slot);
  } else {
    try {
      const raw = window.localStorage.getItem(PENDING_KEY_PREFIX + slot);
      entry = raw === null ? null : JSON.parse(raw);
    } catch {
      entry = null;
    }
  }
  const e = entry as Partial<PendingKey> | null;
  if (!e || typeof e.key !== "string") return null;
  return {
    key: e.key,
    unresolved: e.unresolved === true,
    attempt: typeof e.attempt === "string" ? e.attempt : "",
    ...(typeof e.expectedSeats === "number"
      ? { expectedSeats: e.expectedSeats }
      : {}),
    ...(typeof e.seatTotal === "number" ? { seatTotal: e.seatTotal } : {}),
    ...(typeof e.expectedUsed === "number" ? { expectedUsed: e.expectedUsed } : {}),
    ...(e.returnTo === "setup" || e.returnTo === "addons"
      ? { returnTo: e.returnTo }
      : {}),
  };
}

function writePendingKey(slot: string, entry: PendingKey): void {
  try {
    window.localStorage.setItem(
      PENDING_KEY_PREFIX + slot,
      JSON.stringify(entry),
    );
    memoryPendingKeys.delete(slot);
  } catch {
    memoryPendingKeys.set(slot, entry);
  }
}

function clearPendingKeyIfOwner(slot: string, attempt: string): void {
  if (readPendingKey(slot)?.attempt !== attempt) return; // a newer press owns it
  try {
    window.localStorage.removeItem(PENDING_KEY_PREFIX + slot);
    memoryPendingKeys.delete(slot);
  } catch {
    memoryPendingKeys.set(slot, null);
  }
}

type CardNotice = { text: string; link?: { href: string; label: string } };

export interface AddonCardDeckProps {
  className?: string;
  /** RA-8466: where a checkout started here returns, paid or cancelled. */
  returnTo?: AddonReturnTarget;
  /**
   * RA-8665: a line shown above the cards once the catalogue has loaded,
   * picked by introAudience from the cards drawn: the owner reads the offer
   * when a card offers an owner control, staff read who to ask when a card
   * says ask the owner. Otherwise no line shows.
   */
  intro?: Record<BillingAudience, ReactNode>;
  /** RA-8667: draw only these packs (by SKU). Omitted: every pack. */
  only?: readonly string[];
  /**
   * RA-8667: an offer on a screen outside the Add-Ons page. Each pack is drawn
   * as a compact row, and only when its verdict passes offerInContext. While
   * loading, on a load error, or with nothing to offer, nothing is drawn.
   */
  inContext?: boolean;
  /**
   * RA-9200: one short row of small cards that scrolls inside itself, for the
   * dashboard home. Same packs, verdicts and controls as the full deck. Prices
   * show only beside the owner's offer, so staff see who to ask and no money.
   */
  compactRow?: boolean;
}

const LABEL_STYLE: Record<AddonLabel, string> = {
  included: "bg-success-subtle text-success-subtle-foreground ring-success/20",
  complimentary_pilot:
    "bg-success-subtle text-success-subtle-foreground ring-success/20",
  optional_paid: "bg-brand-navy/5 text-brand-navy ring-brand-navy/15 dark:text-slate-100",
  unavailable: "bg-muted text-muted-foreground ring-border",
  unknown: "bg-muted text-muted-foreground ring-border",
};

/**
 * The deck is a purchase surface, so it carries its own BillingGate: every
 * screen that shows it (the setup step, the Field Add-Ons page, any later one)
 * hides prices and buttons in the iOS app without having to remember to.
 */
export function AddonCardDeck(props: AddonCardDeckProps) {
  return (
    <BillingGate
      fallback={
        <p
          role="status"
          className="py-6 text-center text-sm text-muted-foreground"
        >
          {IOS_ADDONS_MESSAGE}
        </p>
      }
    >
      {/* Everything the deck holds (catalogue access, notices, pending
          purchases) belongs to one signed-in account: AccountScope gives a
          different account a fresh deck that loads its own access. */}
      <AccountScope>
        <AddonCardDeckContent {...props} />
      </AccountScope>
    </BillingGate>
  );
}

function AddonCardDeckContent({
  className,
  returnTo,
  intro,
  only,
  inContext = false,
  compactRow = false,
}: AddonCardDeckProps) {
  // Pending purchase keys are stored per account (see readPendingKey). No
  // purchase starts until the signed-in account is known.
  const accountId = useScopedAccountId();
  const [addons, setAddons] = useState<CatalogAddon[]>([]);
  const [owned, setOwned] = useState<Set<string>>(new Set());
  const [seats, setSeats] = useState<CatalogResponse["technicianSeats"]>(null);
  const [access, setAccess] = useState<CatalogResponse["access"]>(undefined);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [buying, setBuying] = useState<string | null>(null);
  const [notices, setNotices] = useState<Record<string, CardNotice>>({});
  // False once this deck is gone (account changed or page left): late
  // replies then change nothing (see account-scope.tsx).
  const stillCurrent = useStillCurrent();

  const loadCatalog = useCallback(async (): Promise<void> => {
    const r = await fetch("/api/addons/catalog");
    if (!r.ok) throw new Error("catalog");
    const data = (await r.json()) as CatalogResponse;
    if (!stillCurrent()) return;
    setAddons(data.addons ?? []);
    setOwned(new Set(data.owned ?? []));
    setSeats(data.technicianSeats ?? null);
    setAccess(data.access);
  }, [stillCurrent]);

  useEffect(() => {
    loadCatalog()
      .catch(() => {
        if (stillCurrent()) setLoadError(true);
      })
      .finally(() => {
        if (stillCurrent()) setLoading(false);
      });
  }, [loadCatalog, stillCurrent]);

  function setNotice(sku: string, notice: CardNotice) {
    setNotices((prev) => ({ ...prev, [sku]: notice }));
  }

  /** `shownKey`: the unsettled seat order the button named, if it named one. */
  async function handleAdd(sku: string, shownKey?: string) {
    if (!accountId) return; // the button is disabled until the account is known
    setBuying(sku);
    setNotices((prev) => {
      const next = { ...prev };
      delete next[sku];
      return next;
    });
    // One Idempotency-Key per pack until a final answer (see readPendingKey).
    // `pending.unresolved` says whether an EARLIER press with this key ended
    // with an unknown outcome. The key is stored as unresolved before the
    // request goes out: if the page goes away mid-request, the outcome is
    // unknown.
    const attempt = crypto.randomUUID();
    const slot = `${accountId}:${sku}`;
    // A seat pack sends the seat count this page shows, so the server adds a
    // seat only to that count: a repeated press can no longer buy twice even
    // if its key was lost (RA-8271, app/api/addons/checkout).
    const seatPack = addons.find((a) => a.sku === sku)?.perSeat === true;
    const stored = readPendingKey(slot);
    // Another tab started or settled an order since this button was drawn, so it
    // would send something other than it says.
    if (seatPack && stored?.key !== shownKey) {
      setNotice(sku, { text: SEAT_ORDER_CHANGED_MESSAGE });
      loadCatalog().catch(() => {});
      setBuying(null);
      return;
    }
    const pending = stored ?? {
      key: crypto.randomUUID(),
      unresolved: false,
      attempt,
      ...(seatPack && seats ? { expectedSeats: seats.purchased } : {}),
      ...(seatPack && seats?.buy ? { seatTotal: seats.purchased + seats.buy, expectedUsed: seats.used } : {}),
      ...(returnTo ? { returnTo } : {}),
    };
    writePendingKey(slot, { ...pending, unresolved: true, attempt });
    try {
      const res = await fetch("/api/addons/checkout", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": pending.key,
        },
        body: JSON.stringify({
          addonKey: sku,
          ...(pending.expectedSeats !== undefined
            ? { expectedSeats: pending.expectedSeats }
            : {}),
          ...(pending.seatTotal !== undefined ? { seatTotal: pending.seatTotal } : {}),
          ...(pending.expectedUsed !== undefined ? { expectedUsed: pending.expectedUsed } : {}),
          ...(pending.returnTo ? { returnTo: pending.returnTo } : {}),
        }),
      });
      const json: unknown = await res.json().catch(() => null);
      const reply = parseCheckoutReply(res.status, json);
      const replayed = res.headers?.get?.("Idempotent-Replayed") === "true";
      const final = isFinalCheckoutAnswer(res.status, json, reply, {
        unresolved: pending.unresolved,
        replayed,
      });
      // The key belongs to this account's slot, so a final answer clears it
      // even if the deck is gone; nothing else happens for a deck that is gone.
      if (final) clearPendingKeyIfOwner(slot, attempt);
      if (!stillCurrent()) return;
      if (!final) {
        // Unknown outcome: keep the key, say so, and re-read the catalog so a
        // pack that did go through shows as Active.
        setNotice(sku, { text: PURCHASE_UNCONFIRMED_MESSAGE });
        loadCatalog().catch(() => {});
        setBuying(null);
        return;
      }
      switch (reply.kind) {
        case "redirect":
          window.location.href = reply.url;
          return;
        case "updated": {
          // Extra seats on an active seat pack are added in place. What the next
          // order is for is the server's to say, so it is read again.
          // A replay carries the count of an earlier day, so only the button waits.
          setSeats((prev) =>
            replayed
              ? prev && { ...prev, buy: undefined }
              : { purchased: reply.seats, used: prev?.used ?? 0 },
          );
          // A replay tells how the earlier order ended, not what is held today.
          const count = `${reply.seats} field technician seat${reply.seats === 1 ? "" : "s"}`;
          const text = replayed
            ? `Your earlier order went through. It brought you to ${count}.`
            : `${seatsAdded(pending) > 1 ? "Seats" : "Seat"} added. You now have ${count}.`;
          setNotice(sku, { text });
          loadCatalog().catch(() => {
            if (stillCurrent()) setNotice(sku, { text: `${text} Refresh the page before you add more.` });
          });
          break;
        }
        case "needsPlan":
          setNotice(sku, {
            text: PLAN_REQUIRED_MESSAGE,
            link: { href: PLAN_PAGE_HREF, label: "Choose a plan" },
          });
          break;
        case "portalRequired":
          setNotice(sku, {
            text: reply.message,
            link: reply.url
              ? { href: reply.url, label: "Open billing" }
              : undefined,
          });
          break;
        case "unpaidInvoice":
        case "refused":
          setNotice(sku, { text: reply.message });
          // A refusal can mean the seat count moved: show the current one.
          loadCatalog().catch(() => {});
          break;
      }
    } catch {
      // The request may have reached the server before the connection
      // dropped. Keep the key, say the result is unknown, and re-read the
      // catalog so a pack that did go through shows as Active.
      if (!stillCurrent()) return;
      setNotice(sku, { text: PURCHASE_UNCONFIRMED_MESSAGE });
      loadCatalog().catch(() => {});
    }
    setBuying(null);
  }

  // RA-8667: an offer on another screen adds nothing to that screen until it
  // has a verdict to show: no skeleton, and no error line on an invoice.
  if (inContext && (loading || loadError)) return null;

  if (loading && compactRow) {
    return (
      <div className={cn("space-y-2", className)} aria-busy="true">
        <div aria-hidden className="h-15 animate-pulse rounded-md bg-muted sm:h-5" />
        <div aria-hidden className="h-52 animate-pulse rounded-xl bg-muted" />
        <p className="sr-only">Loading Field Add-Ons</p>
      </div>
    );
  }

  if (loading) {
    return (
      <div
        className={cn(
          "grid grid-cols-[repeat(auto-fill,minmax(15rem,17rem))] justify-center gap-5",
          className,
        )}
        aria-busy="true"
      >
        {Array.from({ length: 4 }).map((_, i) => (
          <div
            key={i}
            className="aspect-[5/7] animate-pulse rounded-2xl border border-brand-navy/10 bg-brand-navy/5"
          />
        ))}
        <p className="sr-only">Loading Field Add-Ons</p>
      </div>
    );
  }

  if (loadError) {
    return (
      <p role="alert" className="py-6 text-center text-sm text-destructive">
        Couldn&apos;t load the Field Add-Ons. Please try again shortly.
      </p>
    );
  }

  // RA-8667: the packs this deck draws. On another screen a pack is drawn only
  // when its own verdict passes offerInContext; the screen decides nothing.
  const drawn = addons.filter((a) => {
    if (only && !only.includes(a.sku)) return false;
    if (!inContext) return true;
    return offerInContext(cardAccess({ access }, a.sku, owned.has(a.sku)));
  });

  // RA-8665: from the same card states the cards below are drawn from.
  const audience = introAudience(drawn, access, owned);

  /**
   * The one control a card offers, picked by its verdict's action, and any
   * notice from the last press. Shared by the playing card and the compact
   * offer, so both always offer the same thing.
   */
  function renderControl(addon: CatalogAddon, cardState: AddonAccess) {
    const notice = notices[addon.sku];
    const busy = buying === addon.sku;
    const control = addonControl(cardState);
    // An order whose result is unknown is sent again as it was, so the button
    // names that order until it is settled.
    const unsettled = addon.perSeat && accountId ? readPendingKey(`${accountId}:${addon.sku}`) : null;
    // After a purchase the next order waits for the server's new numbers.
    const unquoted = addon.perSeat && !seats?.buy && !unsettled;
    const count = unsettled ? seatsAdded(unsettled) : addon.perSeat ? (seats?.buy ?? 1) : 1;
    const addLabel =
      count > 1 ? `Add ${count} seats` : cardState.action === "add_seat" ? "Add a seat" : "Add pack";
    return (
      <>
        {control === "manage" ? (
          <div className="flex items-center justify-between gap-2">
            <span className="rounded-md bg-success-subtle px-2.5 py-1 text-xs font-semibold text-success-subtle-foreground ring-1 ring-success/20">
              Active
            </span>
            <Link
              href={PLAN_PAGE_HREF}
              className="text-sm font-medium text-brand-navy underline underline-offset-4 dark:text-slate-100"
            >
              Manage
            </Link>
          </div>
        ) : control === "checkout" ? (
          <button
            type="button"
            onClick={() => handleAdd(addon.sku, unsettled?.key)}
            disabled={busy || !accountId || unquoted}
            className="inline-flex min-h-11 w-full items-center justify-center rounded-lg bg-brand-navy px-4 text-sm font-medium text-white hover:bg-brand-navy-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-bronze disabled:opacity-60"
          >
            {busy ? "Please wait" : addLabel}
          </button>
        ) : control === "preview" ? (
          // RA-8667 item 2: the customer's button, drawn for platform support
          // staff. It only says it is a preview; it never reaches handleAdd.
          <>
            <button
              type="button"
              onClick={() => setNotice(addon.sku, { text: PREVIEW_CONTROL_NOTICE })}
              className="inline-flex min-h-11 w-full items-center justify-center rounded-lg bg-brand-navy px-4 text-sm font-medium text-white hover:bg-brand-navy-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-bronze"
            >
              {addLabel}
            </button>
            <p className="mt-1 text-center text-xs font-medium text-brand-navy dark:text-slate-100">
              {PREVIEW_CONTROL_LABEL}
            </p>
          </>
        ) : control === "choose_plan" ? (
          <Link
            href={PLAN_PAGE_HREF}
            className="inline-flex min-h-11 w-full items-center justify-center rounded-lg border border-brand-navy/20 px-4 text-sm font-medium text-brand-navy hover:bg-brand-navy/5 dark:text-slate-100"
          >
            Choose a plan
          </Link>
        ) : null}
        {notice ? (
          <p
            role="status"
            className="mt-2 text-xs leading-relaxed text-brand-navy dark:text-slate-100"
          >
            {notice.text}{" "}
            {notice.link ? (
              <Link
                href={notice.link.href}
                className="font-semibold underline underline-offset-4"
              >
                {notice.link.label}
              </Link>
            ) : null}
          </p>
        ) : null}
      </>
    );
  }

  if (inContext) {
    if (drawn.length === 0) return null;
    return (
      <div className={cn("space-y-3", className)}>
        {intro && audience ? (
          <p className="text-sm text-muted-foreground">{intro[audience]}</p>
        ) : null}
        {drawn.map((addon) => {
          const cardState = cardAccess({ access }, addon.sku, owned.has(addon.sku));
          const seatUse = addon.perSeat ? seats : null;
          return (
            <section
              key={addon.sku}
              aria-label={`${addon.name} add-on`}
              data-testid={`addon-offer-${addon.sku}`}
              className="flex flex-col gap-3 rounded-xl border border-brand-navy/15 bg-white p-4 sm:flex-row sm:items-center dark:bg-slate-900"
            >
              {/* No drawn mark here: customer screens use no code-drawn
                  graphics (AGENTS.md, Premium Visual rule 1). */}
              <div className="min-w-0 flex-1">
                <p className="text-xs font-medium text-muted-foreground">Add-on pack</p>
                <h3 className="text-sm font-semibold text-brand-navy dark:text-slate-100">
                  {addon.name}
                </h3>
                <p className="text-sm text-muted-foreground">{addon.description}</p>
                <p className="mt-1 text-xs text-muted-foreground">{cardState.reason}</p>
              </div>
              <div className="flex flex-col gap-1 sm:w-56 sm:items-end sm:text-right">
                <p className="text-sm font-semibold tabular-nums text-brand-navy dark:text-slate-100">
                  {formatPrice(addon)}
                </p>
                <p className="text-xs text-muted-foreground">
                  {addonTermsLine(addon.currency)}
                </p>
                {seatUse ? (
                  <p className="text-xs font-medium text-brand-navy dark:text-slate-100">
                    {seatUseLine(seatUse)}
                  </p>
                ) : null}
                <div className="mt-2 w-full">{renderControl(addon, cardState)}</div>
              </div>
            </section>
          );
        })}
      </div>
    );
  }

  if (compactRow) {
    return (
      <div className={cn("space-y-2", className)}>
        {intro && audience ? (
          <p className="text-sm text-muted-foreground">{intro[audience]}</p>
        ) : null}
        <ul
          aria-label="Field Add-Ons"
          className="flex snap-x gap-3 overflow-x-auto overscroll-x-contain pb-2"
        >
          {drawn.map((addon) => {
            const cardState = cardAccess({ access }, addon.sku, owned.has(addon.sku));
            const seatUse = addon.perSeat ? seats : null;
            return (
              <li
                key={addon.sku}
                data-testid={`addon-card-${addon.sku}`}
                className="flex w-60 shrink-0 snap-start flex-col rounded-xl border border-brand-mist bg-white p-3 dark:border-white/10 dark:bg-slate-900"
              >
                <h3 className="text-sm font-semibold text-brand-navy dark:text-slate-100">
                  {addon.name}
                </h3>
                <p className="mt-1 text-xs text-muted-foreground">{addon.description}</p>
                {audience === "owner" ? (
                  <p className="mt-2 text-xs text-muted-foreground">
                    <span className="block text-sm font-semibold tabular-nums text-brand-navy dark:text-slate-100">
                      {formatPrice(addon)}
                    </span>
                    {addonTermsLine(addon.currency)}
                  </p>
                ) : null}
                {seatUse ? (
                  <p className="mt-1 text-xs font-medium text-brand-navy dark:text-slate-100">
                    {seatUseLine(seatUse)}
                  </p>
                ) : null}
                <div className="mt-auto space-y-2 pt-2">
                  {/* A pack on sale needs no label beside its own button. */}
                  {cardState.action === "buy" || cardState.action === "add_seat" ? null : (
                    <p className="text-xs text-muted-foreground">
                      <span
                        data-testid={`addon-label-${addon.sku}`}
                        className={cn(
                          "inline-block rounded-md px-2 py-0.5 font-semibold ring-1",
                          LABEL_STYLE[cardState.label],
                        )}
                      >
                        {ADDON_LABEL_TEXT[cardState.label]}
                      </span>
                      {cardState.reason ? <span className="mt-1 block">{cardState.reason}</span> : null}
                    </p>
                  )}
                  {renderControl(addon, cardState)}
                </div>
              </li>
            );
          })}
        </ul>
      </div>
    );
  }

  return (
    <>
      {intro && audience ? (
        <p className="text-sm text-muted-foreground">
          {intro[audience]}
        </p>
      ) : null}
      <ul
        className={cn(
          // Upright cards of a fixed playing-card width, dealt left to right and
          // centred, rather than columns that stretch into wide rectangles.
          "grid grid-cols-[repeat(auto-fill,minmax(15rem,17rem))] justify-center gap-5",
          className,
        )}
        aria-label="Field Add-Ons"
      >
        {drawn.map((addon) => {
          const isOwned = owned.has(addon.sku);
          const mark = cardMark(addon.sku, addon.name);
          const seatUse = addon.perSeat ? seats : null;
          const cardState = cardAccess({ access }, addon.sku, isOwned);
          return (
            <li key={addon.sku} data-testid={`addon-card-${addon.sku}`}>
              <article
                aria-label={addon.name}
                className={cn(
                  "relative flex h-full min-h-[23.8rem] flex-col rounded-2xl border bg-white p-4 shadow-[0_1px_0_rgba(28,46,71,0.06),0_8px_24px_-12px_rgba(28,46,71,0.35)]",
                  "transition-transform duration-200 motion-safe:hover:-translate-y-1 focus-within:ring-2 focus-within:ring-brand-navy/35",
                  "dark:bg-slate-900",
                  isOwned
                    ? "border-success/40 ring-1 ring-success/25"
                    : "border-brand-navy/15",
                )}
              >
                {/* Corner index, top left, as on a playing card. */}
                <span
                  aria-hidden
                  className="absolute left-3 top-3 flex flex-col items-center text-sm font-semibold leading-none text-brand-navy dark:text-slate-100"
                >
                  {mark}
                </span>
                {/* Corner index, bottom right, upside down. */}
                <span
                  aria-hidden
                  className="absolute bottom-3 right-3 rotate-180 text-sm font-semibold leading-none text-brand-navy dark:text-slate-100"
                >
                  {mark}
                </span>

                <div className="mx-3 mt-4 flex flex-1 flex-col items-center rounded-xl border border-brand-bronze/25 px-3 pb-3 pt-5 text-center">
                  <span
                    aria-hidden
                    className="flex h-16 w-16 items-center justify-center rounded-full bg-brand-navy text-3xl leading-none text-white ring-2 ring-brand-gold/50"
                  >
                    {mark}
                  </span>
                  <h3 className="mt-4 text-base font-semibold leading-snug text-brand-navy dark:text-slate-100">
                    {addon.name}
                  </h3>
                  <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
                    {addon.description}
                  </p>
                  <p className="mt-auto pt-4 text-sm font-semibold tabular-nums text-brand-navy dark:text-slate-100">
                    {formatPrice(addon)}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {addonTermsLine(addon.currency)}
                  </p>
                  {seatUse ? (
                    <p className="mt-1 text-xs font-medium text-brand-navy dark:text-slate-100">
                      {seatUseLine(seatUse)}
                    </p>
                  ) : null}
                </div>

                <div className="mx-3 mt-3 mb-5">
                  <div className="mb-2 flex flex-col items-center gap-1 text-center">
                    <span
                      data-testid={`addon-label-${addon.sku}`}
                      className={cn(
                        "rounded-md px-2.5 py-1 text-xs font-semibold ring-1",
                        LABEL_STYLE[cardState.label],
                      )}
                    >
                      {ADDON_LABEL_TEXT[cardState.label]}
                    </span>
                    {cardState.reason ? (
                      <p className="text-xs leading-relaxed text-muted-foreground">
                        {cardState.reason}
                      </p>
                    ) : null}
                  </div>
                  {renderControl(addon, cardState)}
                </div>
              </article>
            </li>
          );
        })}
      </ul>
    </>
  );
}
