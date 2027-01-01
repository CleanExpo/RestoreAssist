/**
 * RA-8709 / RA-8713 / RA-8708 — one owner ends a base plan.
 *
 * Driven through the real webhook POST, with Stripe, the database, the email
 * ledger and the in-app notices held in memory (plan-end-doubles.ts). Stripe's
 * copy of a subscription changes only when the code asks Stripe to cancel it,
 * so these tests see what the account's readers do after a refund.
 *
 * - RA-8709: a full refund that ends the plan also ends the Stripe
 *   subscription, so the next Stripe event cannot switch the account back on.
 * - RA-8713: an add-on refund never cancels the account, whether or not a base
 *   subscription id is on file.
 * - RA-8708: a refund that ends the plan tells the holder once, and Stripe's
 *   own "subscription deleted" that follows does not tell them again.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/prisma", async () => {
  const { prismaDouble } = await import("@/lib/billing/__tests__/plan-end-doubles");
  return { prisma: prismaDouble() };
});
vi.mock("@/lib/stripe", async () => {
  const { stripeDouble } = await import("@/lib/billing/__tests__/plan-end-doubles");
  return { stripe: stripeDouble(vi.fn()) };
});
vi.mock("@/lib/email-delivery-ledger", async () => {
  const { ledgerDouble } = await import("@/lib/billing/__tests__/plan-end-doubles");
  return ledgerDouble();
});
vi.mock("@/lib/notifications", async () => {
  const { notificationsDouble } = await import(
    "@/lib/billing/__tests__/plan-end-doubles"
  );
  return notificationsDouble();
});
vi.mock("@/lib/email", () => ({
  sendSubscriptionActivatedEmail: vi.fn(async () => {}),
  sendSubscriptionCancelledEmail: vi.fn(async () => {}),
  sendPaymentFailedEmail: vi.fn(async () => {}),
}));
vi.mock("@/lib/observability", () => ({ reportError: vi.fn() }));
vi.mock("next/headers", () => ({
  headers: vi.fn().mockResolvedValue(new Map([["stripe-signature", "sig"]])),
}));
process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_secret";

import { endBasePlan, POST } from "../route";
import { stripe } from "@/lib/stripe";
import { reportError } from "@/lib/observability";
import { PRICING_CONFIG } from "@/lib/pricing";
import { TECHNICIAN_SEATS_ADDON_SUBSCRIPTION_TYPE } from "@/lib/billing/technician-seats-addon";
import {
  state,
  resetState,
  sendsFor,
} from "@/lib/billing/__tests__/plan-end-doubles";

type Row = Record<string, any>;
const cancel = () => vi.mocked(stripe.subscriptions.cancel);

const BASE_PRICE = PRICING_CONFIG.prices.monthly;
let n = 0;

function stripeHolds(id: string, over: Row = {}): void {
  state.stripe.set(id, {
    id,
    status: "active",
    customer: "cus_1",
    metadata: { userId: "u1" },
    items: {
      data: [{ current_period_end: 2_000_000_000, price: { id: BASE_PRICE } }],
    },
    ...over,
  });
}

function seatAddon(id: string): void {
  stripeHolds(id, {
    metadata: { userId: "u1", type: TECHNICIAN_SEATS_ADDON_SUBSCRIPTION_TYPE },
    items: {
      data: [{ current_period_end: 2_000_000_000, price: { id: "price_seat" } }],
    },
  });
}

function seedUser(over: Row = {}): Row {
  const row: Row = {
    id: "u1",
    email: "holder@example.test",
    name: "Holder",
    stripeCustomerId: "cus_1",
    subscriptionId: "sub_base",
    subscriptionStatus: "ACTIVE",
    subscriptionPlan: "Monthly Plan",
    subscriptionEndsAt: null,
    lifetimeAccess: false,
    ...over,
  };
  state.users.push(row);
  return row;
}

/** A charge on `subscriptionId`'s invoice (null: a one-off invoice). */
function chargeFor(subscriptionId: string | null, over: Row = {}): Row {
  const pi = `pi_${++n}`;
  const invoice = `in_${n}`;
  state.invoicePayments.set(pi, invoice);
  state.invoices.set(invoice, subscriptionId);
  return {
    id: `ch_${n}`,
    refunded: true,
    customer: "cus_1",
    payment_intent: pi,
    ...over,
  };
}

const refund = (charge: Row) => ({
  id: `evt_${++n}`,
  type: "charge.refunded",
  data: { object: charge },
});
const updated = (id: string) => ({
  id: `evt_${++n}`,
  type: "customer.subscription.updated",
  data: { object: { ...state.stripe.get(id) } },
});
const deleted = (id: string) => ({
  id: `evt_${++n}`,
  type: "customer.subscription.deleted",
  data: { object: { ...state.stripe.get(id) } },
});

async function deliver(event: unknown): Promise<number> {
  vi.mocked(stripe.webhooks.constructEvent).mockReturnValue(event as never);
  const res = await POST(
    new NextRequest("http://localhost/api/webhooks/stripe", {
      method: "POST",
      body: "{}",
      headers: { "stripe-signature": "sig" },
    }),
  );
  return res.status;
}

const ENDED = (id: string) => `subscription-ended:${id}`;

beforeEach(() => {
  resetState();
  vi.clearAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe("RA-8709: a full refund that ends the plan ends the Stripe subscription", () => {
  it("cancels the refunded subscription in Stripe and the account", async () => {
    const user = seedUser();
    stripeHolds("sub_base");

    expect(await deliver(refund(chargeFor("sub_base")))).toBe(200);

    expect(cancel()).toHaveBeenCalledTimes(1);
    expect(cancel().mock.calls[0][0]).toBe("sub_base");
    expect(state.stripe.get("sub_base")?.status).toBe("canceled");
    expect(user.subscriptionStatus).toBe("CANCELED");
  });

  it("the next Stripe 'subscription updated' event leaves the account CANCELED", async () => {
    const user = seedUser();
    stripeHolds("sub_base");
    await deliver(refund(chargeFor("sub_base")));

    expect(await deliver(updated("sub_base"))).toBe(200);

    expect(user.subscriptionStatus).toBe("CANCELED");
  });

  it.each([
    ["a partial refund", () => chargeFor("sub_base", { refunded: false })],
    ["a one-off charge with no invoice", () => ({
      id: "ch_x",
      refunded: true,
      customer: "cus_1",
      payment_intent: "pi_none",
    })],
    ["an invoice with no subscription", () => chargeFor(null)],
    ["an invoice of a subscription the account no longer holds", () => {
      stripeHolds("sub_old");
      return chargeFor("sub_old");
    }],
  ])("%s leaves the account and Stripe alone", async (_name, charge) => {
    const user = seedUser();
    stripeHolds("sub_base");

    expect(await deliver(refund(charge()))).toBe(200);

    expect(cancel()).not.toHaveBeenCalled();
    expect(user.subscriptionStatus).toBe("ACTIVE");
    expect(state.stripe.get("sub_base")?.status).toBe("active");
  });

  it("a failed Stripe cancel fails the delivery, and its retry finishes the job", async () => {
    const user = seedUser();
    stripeHolds("sub_base");
    state.cancelFailure = Object.assign(new Error("Stripe is down"), {
      type: "StripeConnectionError",
    });
    const event = refund(chargeFor("sub_base"));

    expect(await deliver(event)).toBe(500);
    expect(state.webhookEvents.get(event.id)?.status).toBe("FAILED");
    expect(state.stripe.get("sub_base")?.status).toBe("active");

    // Stripe sends the same event again.
    expect(await deliver(event)).toBe(200);
    expect(state.stripe.get("sub_base")?.status).toBe("canceled");
    expect(user.subscriptionStatus).toBe("CANCELED");
    expect(sendsFor(ENDED("sub_base"))).toBe(1);
  });

  it("a subscription Stripe already cancelled counts as ended", async () => {
    const user = seedUser();
    stripeHolds("sub_base", { status: "canceled" });

    expect(await deliver(refund(chargeFor("sub_base")))).toBe(200);
    expect(user.subscriptionStatus).toBe("CANCELED");
  });

  it("a subscription Stripe no longer knows counts as ended", async () => {
    const user = seedUser();

    expect(await deliver(refund(chargeFor("sub_base")))).toBe(200);
    expect(user.subscriptionStatus).toBe("CANCELED");
  });

  it("a second refund event for the same subscription makes no harmful call", async () => {
    const user = seedUser();
    stripeHolds("sub_base");
    await deliver(refund(chargeFor("sub_base")));

    expect(await deliver(refund(chargeFor("sub_base")))).toBe(200);

    expect(state.stripe.get("sub_base")?.status).toBe("canceled");
    expect(user.subscriptionStatus).toBe("CANCELED");
    expect(sendsFor(ENDED("sub_base"))).toBe(1);
  });
});

describe("RA-8713: an add-on refund never cancels the account", () => {
  it("a trial customer with no plan on file keeps their trial", async () => {
    const user = seedUser({ subscriptionId: null, subscriptionStatus: "TRIAL" });
    seatAddon("sub_seat");

    expect(await deliver(refund(chargeFor("sub_seat")))).toBe(200);

    expect(user.subscriptionStatus).toBe("TRIAL");
    expect(cancel()).not.toHaveBeenCalled();
    expect(reportError).toHaveBeenCalled();
  });

  it("an add-on on the base plan price is still an add-on (the add-on marker alone refuses it)", async () => {
    const user = seedUser({ subscriptionId: null });
    stripeHolds("sub_seat_base_price", {
      metadata: { userId: "u1", type: TECHNICIAN_SEATS_ADDON_SUBSCRIPTION_TYPE },
    });

    expect(await deliver(refund(chargeFor("sub_seat_base_price")))).toBe(200);

    expect(user.subscriptionStatus).toBe("ACTIVE");
    expect(cancel()).not.toHaveBeenCalled();
  });

  it("a subscription that names the account on another price is refused (the price alone refuses it)", async () => {
    const user = seedUser({ subscriptionId: null });
    stripeHolds("sub_other_price", {
      items: { data: [{ current_period_end: 2_000_000_000, price: { id: "price_other" } }] },
    });

    expect(await deliver(refund(chargeFor("sub_other_price")))).toBe(200);

    expect(user.subscriptionStatus).toBe("ACTIVE");
    expect(cancel()).not.toHaveBeenCalled();
  });

  it("a lifetime customer keeps their status", async () => {
    const user = seedUser({ subscriptionId: null, lifetimeAccess: true });
    seatAddon("sub_seat");

    expect(await deliver(refund(chargeFor("sub_seat")))).toBe(200);

    expect(user.subscriptionStatus).toBe("ACTIVE");
    expect(cancel()).not.toHaveBeenCalled();
  });

  it("an add-on refund leaves an account holding a base plan alone", async () => {
    const user = seedUser();
    stripeHolds("sub_base");
    seatAddon("sub_seat");

    expect(await deliver(refund(chargeFor("sub_seat")))).toBe(200);

    expect(user.subscriptionStatus).toBe("ACTIVE");
    expect(cancel()).not.toHaveBeenCalled();
  });

  it("RA-6939: no id on file and a refunded base plan still ends the plan", async () => {
    const user = seedUser({ subscriptionId: null });
    stripeHolds("sub_base");

    expect(await deliver(refund(chargeFor("sub_base")))).toBe(200);

    expect(user.subscriptionStatus).toBe("CANCELED");
    expect(state.stripe.get("sub_base")?.status).toBe("canceled");
  });

  it("no id on file and a base plan that names another user is refused, Stripe untouched", async () => {
    const user = seedUser({ subscriptionId: null });
    stripeHolds("sub_foreign", { metadata: { userId: "u2" } });

    expect(await deliver(refund(chargeFor("sub_foreign")))).toBe(200);

    expect(user.subscriptionStatus).toBe("ACTIVE");
    expect(cancel()).not.toHaveBeenCalled();
    expect(state.stripe.get("sub_foreign")?.status).toBe("active");
  });

  it("no id on file and another customer's base plan that names nobody is refused", async () => {
    const user = seedUser({ subscriptionId: null });
    stripeHolds("sub_other", { metadata: {}, customer: "cus_2" });

    expect(await deliver(refund(chargeFor("sub_other")))).toBe(200);

    expect(user.subscriptionStatus).toBe("ACTIVE");
    expect(cancel()).not.toHaveBeenCalled();
  });

  it("no id on file and a subscription that cannot be read is refused for a person", async () => {
    const user = seedUser({ subscriptionId: null });

    expect(await deliver(refund(chargeFor("sub_gone")))).toBe(200);

    expect(user.subscriptionStatus).toBe("ACTIVE");
    expect(cancel()).not.toHaveBeenCalled();
    expect(reportError).toHaveBeenCalled();
  });
});

describe("RA-8708: a refund that ends the plan tells the holder once", () => {
  it("one email and one in-app notice", async () => {
    seedUser();
    stripeHolds("sub_base");

    await deliver(refund(chargeFor("sub_base")));

    expect(sendsFor(ENDED("sub_base"))).toBe(1);
    expect([...state.notices]).toEqual(["subscription-ended-sub_base"]);
  });

  it("Stripe's 'subscription deleted' that follows sends nothing more", async () => {
    const user = seedUser();
    stripeHolds("sub_base");
    await deliver(refund(chargeFor("sub_base")));

    expect(await deliver(deleted("sub_base"))).toBe(200);

    expect(user.subscriptionStatus).toBe("CANCELED");
    expect(sendsFor(ENDED("sub_base"))).toBe(1);
    expect(state.notices.size).toBe(1);
  });

  it("no id on file and the customer's own base plan naming nobody: ended and told once", async () => {
    const user = seedUser({ subscriptionId: null });
    stripeHolds("sub_legacy", { metadata: {} });

    expect(await deliver(refund(chargeFor("sub_legacy")))).toBe(200);

    expect(user.subscriptionStatus).toBe("CANCELED");
    expect(sendsFor(ENDED("sub_legacy"))).toBe(1);
    expect([...state.notices]).toEqual(["subscription-ended-sub_legacy"]);
  });

  it("a refused refund tells nobody", async () => {
    seedUser();
    stripeHolds("sub_base");
    stripeHolds("sub_old");

    await deliver(refund(chargeFor("sub_old")));

    expect(state.ledger.size).toBe(0);
    expect(state.notices.size).toBe(0);
  });
});

describe("an end that no Stripe event reported is on record", () => {
  const ends = () => [...state.history.values()].filter((row) => row.eventType === "CANCELED");

  it("records a refunded plan's end, with the change that ends it", async () => {
    seedUser();
    stripeHolds("sub_base");
    expect(await deliver(refund(chargeFor("sub_base")))).toBe(200);
    expect(ends()).toMatchObject([{ userId: "u1", payload: { subscriptionId: "sub_base" } }]);
  });

  it("records the end the nightly check finds, once however often it runs", async () => {
    seedUser();
    stripeHolds("sub_base", { status: "canceled" });
    for (let night = 0; night < 2; night++) {
      await endBasePlan({ userId: "u1", subscription: state.stripe.get("sub_base") as never, cause: "reconciled" });
    }
    expect(ends()).toHaveLength(1);
  });

  it("records no end that was refused", async () => {
    seedUser();
    stripeHolds("sub_base");
    stripeHolds("sub_old");
    await deliver(refund(chargeFor("sub_old")));
    expect(ends()).toEqual([]);
  });
});
