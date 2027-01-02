"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  isFinalCheckoutAnswer,
  parseCheckoutReply,
} from "@/lib/billing/checkout-return";
import type { CheckoutReply } from "@/lib/billing/checkout-return";
import { TECHNICIAN_SEATS_ADDON } from "@/lib/billing/technician-seats-addon";
import {
  PREVIEW_CONTROL_LABEL,
  PREVIEW_CONTROL_NOTICE,
  addonControl,
} from "@/lib/billing/addon-access";
import Link from "next/link";
import BillingGate from "@/components/capacitor/BillingGate";
import { useAddonVerdict } from "@/components/addons/useAddonVerdict";
import { AccountScope, useStillCurrent } from "@/components/addons/account-scope";
import {
  ADDON_PRICE_TERMS,
  PLAN_PAGE_HREF,
  addonTermsLine,
} from "@/components/addons/AddonCardDeck";

const NETWORK_MESSAGE = "Could not reach the server. Please try again.";

const SEAT_REQUEST = {
  url: "/api/addons/checkout",
  body: {
    addonKey: TECHNICIAN_SEATS_ADDON.sku,
    returnTo: "team-invite",
  },
};
const PLAN_REQUEST = {
  url: "/api/create-checkout-session",
  body: { plan: "monthly", returnTo: "team-invite" },
};

export type SeatOrder = { held: number; used: number; buy: number; buyForInvite: number };

type Props = {
  headline?: string;
  /**
   * False when another place on the page sells the seat (the Team page lets
   * one place sell at a time). The panel then shows its headline and points
   * to that place, with no control and no fetch.
   */
  sells?: boolean;
  /** Where the seat is sold instead, said when `sells` is false. */
  soldElsewhere?: string;
  /** Buying to invite one more, not only to unlock the technician already here. */
  addingTechnician?: boolean;
  /**
   * What the server says the next order is for. The button names that number and
   * sends it back, and checkout refuses it if the business has changed since. With
   * none, nothing is sold.
   */
  order: SeatOrder | null;
  /** Seats bought here are off: the card was declined, or they were cancelled. */
  notPaid?: boolean;
  /** Runs before the page can leave for Stripe, so the entry survives the trip. */
  onBeforeBuy: () => void;
  /** A seat was added without leaving the page. */
  onSeatAdded: () => void;
  /** Read the order again: it is missing, or checkout said it has changed. */
  onRefresh: () => void;
};

/**
 * RA-8667: the control comes from the server's verdict for the technician
 * seat pack (addonAccess, through GET /api/addons/catalog), turned into a
 * control by the shared addonControl rule, the same one the card deck uses:
 * checkout (buy, add_seat) shows the price and "Buy a seat"; preview shows the
 * same, with a button that only says it is a preview; choose_plan
 * shows the price and a plan link; manage shows a Manage link; ask_owner tells
 * staff who to ask; anything else, or no verdict, shows no control. The page
 * no longer picks a buyer from the session role. In the iOS app only the
 * headline shows, and nothing is loaded (BillingGate).
 *
 * The offer's state (verdict, portal link, blocked flag, message, lost keys)
 * belongs to one signed-in account, so the offer sits in AccountScope and a
 * checkout reply that outlives it changes nothing (account-scope.tsx).
 */
export function SeatLimitPanel({
  headline,
  sells = true,
  soldElsewhere,
  ...offer
}: Props) {
  return (
    <div
      role="region"
      aria-label="Technician seat needed"
      className="mt-4 space-y-3 rounded-lg border border-neutral-300 bg-white p-4 text-sm text-neutral-900 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-50"
    >
      <p>
        {headline ??
          (offer.addingTechnician && offer.order?.buyForInvite === 0
            ? "Your entry is saved."
            : "All your technician seats are in use. Your entry is saved.")}
      </p>
      {/* Everything but the headline is billing, so all of it sits in one
          BillingGate: the iOS app shows the headline only. */}
      <BillingGate fallback={null}>
        {sells ? (
          <AccountScope>
            <SeatOffer {...offer} />
          </AccountScope>
        ) : soldElsewhere ? (
          <p>{soldElsewhere}</p>
        ) : null}
      </BillingGate>
    </div>
  );
}

function SeatOffer({
  addingTechnician = false,
  order,
  notPaid = false,
  onBeforeBuy,
  onSeatAdded,
  onRefresh,
}: Omit<Props, "headline" | "sells" | "soldElsewhere">) {
  const verdict = useAddonVerdict(TECHNICIAN_SEATS_ADDON.sku);
  const control = addonControl(verdict);
  const [buying, setBuying] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [portal, setPortal] = useState<string | null>(null);
  const [blocked, setBlocked] = useState(false);
  // One key per click. A lost or unclear response keeps it, so the retry
  // replays the same order: the key only stands for the body first sent with it.
  const lostKeys = useRef(new Map<string, { key: string; body: string }>());
  // How many seats that order is for, which the button names until it is settled.
  const [unsettled, setUnsettled] = useState<number | null>(null);
  // False once this offer is gone (account changed or page left).
  const stillCurrent = useStillCurrent();

  // Back from Stripe restores this page from the browser cache, button disabled.
  useEffect(() => {
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) setBuying(false);
    };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);

  const needed = order ? (addingTechnician ? order.buyForInvite : order.buy) : 1;
  const seats = unsettled ?? needed;
  const buyLabel = seats === 1 ? "Buy a seat" : `Buy ${seats} seats`;
  const seatRequest = {
    url: SEAT_REQUEST.url,
    body: {
      ...SEAT_REQUEST.body,
      addingTechnician,
      ...(order ? { expectedSeats: order.held, expectedUsed: order.used, seatTotal: order.held + needed } : {}),
    },
  };

  async function send(request: typeof seatRequest | typeof PLAN_REQUEST) {
    const kept = lostKeys.current.get(request.url);
    const sent = kept ?? {
      key: globalThis.crypto.randomUUID(),
      body: JSON.stringify(request.body),
    };
    lostKeys.current.set(request.url, sent);
    const res = await fetch(request.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Idempotency-Key": sent.key },
      body: sent.body,
    });
    const json: unknown = await res.json().catch(() => null);
    const reply = parseCheckoutReply(res.status, json);
    // RA-8272: release the key only on a readable reply that names an outcome.
    // An unreadable body or a 5xx may have started a purchase, so the next
    // press replays it instead of buying a second seat.
    if (
      isFinalCheckoutAnswer(res.status, json, reply, {
        unresolved: kept !== undefined,
        replayed: res.headers?.get?.("Idempotent-Replayed") === "true",
      })
    ) {
      lostKeys.current.delete(request.url);
    }
    return reply;
  }

  /** Returns true when the page is on its way to Stripe. */
  function settle(reply: CheckoutReply): boolean {
    switch (reply.kind) {
      case "redirect":
        window.location.assign(reply.url);
        return true;
      case "updated":
        onSeatAdded();
        return false;
      case "unpaidInvoice":
        setBlocked(true);
        setMessage(reply.message);
        return false;
      case "portalRequired":
        setBlocked(true);
        setMessage(reply.message);
        setPortal(reply.url);
        return false;
      case "needsPlan":
        setMessage("Your plan could not be confirmed. Please try again.");
        return false;
      case "refused":
        setMessage(reply.message);
        onRefresh();
        return false;
    }
  }

  async function buySeat() {
    setBuying(true);
    setMessage(null);
    setUnsettled(seats);
    onBeforeBuy();
    let leaving = false;
    try {
      // After each await: an offer that is gone sends nothing more and
      // shows, calls or opens nothing for a reply made for its account.
      let reply = await send(seatRequest);
      if (!stillCurrent()) return;
      if (reply.kind === "needsPlan") {
        reply = await send(PLAN_REQUEST);
        if (!stillCurrent()) return;
        // Stripe says a plan exists but this app missed it. Catch up once, so a
        // late webhook doesn't send a paying owner to the billing portal.
        if (reply.kind === "portalRequired") {
          await fetch("/api/subscription?refresh=true");
          if (!stillCurrent()) return;
          reply = await send(seatRequest);
          if (!stillCurrent()) return;
          if (reply.kind === "needsPlan") reply = await send(PLAN_REQUEST);
          if (!stillCurrent()) return;
        }
      }
      leaving = settle(reply);
    } catch {
      if (stillCurrent()) setMessage(NETWORK_MESSAGE);
    } finally {
      if (!leaving && stillCurrent()) {
        setBuying(false);
        if (!lostKeys.current.has(SEAT_REQUEST.url)) setUnsettled(null);
      }
    }
  }

  return (
    <>
      {verdict?.action === "ask_owner" && (
        <p>Ask your business owner to add a technician seat, then send this again.</p>
      )}
      {notPaid && verdict?.action !== "ask_owner" && (
        <p>
          If your card was declined, pay the invoice in{" "}
          <Link href={PLAN_PAGE_HREF} className="underline">
            Subscription settings
          </Link>
          . If you cancelled the seats, add them again here.
        </p>
      )}
      {(control === "checkout" || control === "preview") && !blocked && !order && (
        <>
          <p>We couldn&apos;t check how many seats you need.</p>
          <Button type="button" variant="outline" onClick={onRefresh}>
            Check again
          </Button>
        </>
      )}
      {(control === "checkout" || control === "preview") && !blocked && order && seats === 0 && (
        <p>A seat is available now, and there is nothing to buy. Send the invitation again.</p>
      )}
      {(control === "checkout" || control === "preview") && !blocked && order && seats > 0 && (
        <>
          <p>
            Add a seat for ${TECHNICIAN_SEATS_ADDON.amount} per month (
            {addonTermsLine(TECHNICIAN_SEATS_ADDON.currency)}). If a technician
            is on your free trial seat, this replaces it, so Stripe shows one
            seat for each technician.
            {seats > 1 &&
              ` ${seats} seats are needed, which adds $${seats * TECHNICIAN_SEATS_ADDON.amount} per month.`}
          </p>
          <p className="text-neutral-600 dark:text-neutral-300">{ADDON_PRICE_TERMS}</p>
          {control === "checkout" ? (
            <Button type="button" onClick={buySeat} disabled={buying}>
              {buyLabel}
            </Button>
          ) : (
            <>
              <Button
                type="button"
                onClick={() => setMessage(PREVIEW_CONTROL_NOTICE)}
              >
                {buyLabel}
              </Button>
              <p className="font-medium">{PREVIEW_CONTROL_LABEL}</p>
            </>
          )}
        </>
      )}
      {(control === "choose_plan" || control === "manage") && verdict && (
        <>
          <p>
            {verdict.reason} A technician seat is ${TECHNICIAN_SEATS_ADDON.amount}{" "}
            per month ({addonTermsLine(TECHNICIAN_SEATS_ADDON.currency)}).
          </p>
          <Link href={PLAN_PAGE_HREF} className="underline">
            {control === "choose_plan" ? "Choose a plan" : "Manage"}
          </Link>
        </>
      )}
      {message && <p role="alert">{message}</p>}
      {portal && (
        <a href={portal} className="underline">
          Open the billing portal
        </a>
      )}
    </>
  );
}
