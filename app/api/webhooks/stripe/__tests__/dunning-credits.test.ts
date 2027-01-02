/**
 * RA-6968 — unlimited-credit grant + dunning state transitions.
 *
 * Covers the previously-untested money-path handlers in the webhook switch:
 *   - customer.subscription.created  → ACTIVE + unlimited credits (999999)
 *   - invoice.payment_succeeded      → renewal refreshes billing dates + credits,
 *                                      resolving the subscription via the
 *                                      2026-05-27 parent.subscription_details path
 *   - invoice.payment_failed         → PAST_DUE (dunning)
 *
 * Credit granting is asserted idempotent/guarded: every delivery SETS
 * creditsRemaining to a fixed 999999 (never a read-modify-write increment), so a
 * replayed webhook converges to the same balance.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

// The account as it was read, before Stripe is asked. Every write is for that.
const { READ_AT } = vi.hoisted(() => ({ READ_AT: new Date("2026-12-01T00:00:00Z") }));
const asRead = (subscriptionId: string | null) => ({
  subscriptionId,
  subscriptionStatus: "TRIAL",
  subscriptionEndsAt: null,
  updatedAt: READ_AT,
});

vi.mock("@/lib/prisma", () => {
  const prisma: Record<string, unknown> = {
    subscriptionEvent: {
      findUnique: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
      create: vi.fn().mockResolvedValue({ id: "history_1" }),
    },
    stripeWebhookEvent: {
      create: vi.fn().mockResolvedValue({}),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    user: {
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      // RA-8431: the account is read before Stripe. This one is found by its
      // customer or by sub_1, and holds no other subscription.
      findFirst: vi.fn(
        async ({ where }: { where: Record<string, unknown> }) =>
          where.stripeCustomerId || where.subscriptionId === "sub_1"
            ? {
                id: (where.id as string) ?? "u1",
                subscriptionId: where.subscriptionId ?? null,
                subscriptionStatus: "TRIAL",
                subscriptionEndsAt: null,
                updatedAt: READ_AT,
              }
            : null,
      ),
    },
  };
  prisma.$transaction = async (work: (tx: unknown) => unknown) => work(prisma);
  return { prisma };
});
vi.mock("@/lib/stripe", async () => {
  const { eventsAsDelivered } = await import(
    "@/lib/billing/__tests__/stripe-events-double"
  );
  const constructEvent = vi.fn();
  return {
    stripe: {
      webhooks: { constructEvent },
      subscriptions: { retrieve: vi.fn() },
      invoices: { retrieve: vi.fn(async (id: string) => ({ id, status: "open", amount_remaining: 9900, currency: "aud" })) },
      events: eventsAsDelivered(constructEvent),
    },
  };
});
vi.mock("next/headers", () => ({
  headers: vi.fn().mockResolvedValue(new Map([["stripe-signature", "sig"]])),
}));
process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_secret";

/** Stripe holds the subscription exactly as the delivered event shows it. */
function stripeHoldsTheEvent() {
  subscriptionsRetrieve.mockImplementation(
    async () =>
      (
        vi.mocked(stripe.webhooks.constructEvent).mock.results.at(-1)
          ?.value as { data: { object: unknown } }
      ).data.object,
  );
}

import { POST } from "../route";
import { prisma } from "@/lib/prisma";
import { stripe } from "@/lib/stripe";

const userUpdateMany = (
  prisma as unknown as { user: { updateMany: ReturnType<typeof vi.fn> } }
).user.updateMany;
const subscriptionsRetrieve = (
  stripe as unknown as {
    subscriptions: { retrieve: ReturnType<typeof vi.fn> };
  }
).subscriptions.retrieve;

// 2026-05-27: period end lives on the SubscriptionItem, not the Subscription root.
const PERIOD_END_UNIX = 1_800_000_000;
const PERIOD_START_UNIX = 1_797_000_000;

function makeEvent(type: string, object: Record<string, unknown>) {
  return {
    id: `evt_${Math.random().toString(36).slice(2)}`,
    type,
    data: { object },
  };
}

function makeRequest() {
  return new NextRequest("http://localhost/api/webhooks/stripe", {
    method: "POST",
    body: "{}",
    headers: { "stripe-signature": "sig" },
  });
}

describe("customer.subscription.created — unlimited credit grant (RA-6968)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stripeHoldsTheEvent();
    userUpdateMany.mockResolvedValue({ count: 1 });
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  it("activates the customer and grants unlimited credits", async () => {
    vi.mocked(stripe.webhooks.constructEvent).mockReturnValue(
      makeEvent("customer.subscription.created", {
        id: "sub_new",
        status: "active",
        customer: "cus_1",
        items: { data: [{ current_period_end: PERIOD_END_UNIX, price: { id: "price_plan" } }] },
      }) as never,
    );

    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    expect(userUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          stripeCustomerId: "cus_1",
          AND: [asRead(null)],
        },
        data: expect.objectContaining({
          subscriptionStatus: "ACTIVE",
          subscriptionId: "sub_new",
          creditsRemaining: 999999,
          subscriptionEndsAt: new Date(PERIOD_END_UNIX * 1000),
          nextBillingDate: new Date(PERIOD_END_UNIX * 1000),
        }),
      }),
    );
  });

  it("an add-on that says only its SKU is not recorded as the plan", async () => {
    vi.mocked(stripe.webhooks.constructEvent).mockReturnValue(
      makeEvent("customer.subscription.created", {
        id: "sub_seat",
        status: "active",
        customer: "cus_1",
        metadata: { sku: "TECHNICIAN_SEATS", userId: "u1" },
        items: { data: [{ current_period_end: PERIOD_END_UNIX, price: { id: "price_seat" } }] },
      }) as never,
    );
    expect((await POST(makeRequest())).status).toBe(200);
    expect(userUpdateMany).not.toHaveBeenCalled();
  });

  it("starts the month's reports again for a new plan", async () => {
    vi.mocked(stripe.webhooks.constructEvent).mockReturnValue(
      makeEvent("customer.subscription.created", {
        id: "sub_new",
        status: "active",
        customer: "cus_1",
        items: { data: [{ current_period_end: PERIOD_END_UNIX, price: { id: "price_plan" } }] },
      }) as never,
    );
    expect((await POST(makeRequest())).status).toBe(200);
    expect(userUpdateMany.mock.calls[0][0].data).toMatchObject({ monthlyReportsUsed: 0 });
  });

  it("activates only the named owner when the subscription names a user", async () => {
    vi.mocked(stripe.webhooks.constructEvent).mockReturnValue(
      makeEvent("customer.subscription.created", {
        id: "sub_new",
        status: "active",
        customer: "cus_1",
        metadata: { userId: "u2" },
        items: { data: [{ current_period_end: PERIOD_END_UNIX, price: { id: "price_plan" } }] },
      }) as never,
    );

    expect((await POST(makeRequest())).status).toBe(200);
    expect(userUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          stripeCustomerId: "cus_1",
          id: "u2",
          AND: [asRead(null)],
        },
      }),
    );
  });
});

describe("customer.subscription.created — only a live plan activates (RA-8431)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stripeHoldsTheEvent();
    userUpdateMany.mockResolvedValue({ count: 1 });
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  // Owner ruling 05/12/2026: these are not a running plan, so the created event
  // writes nothing (it used to write ACTIVE for any status).
  it.each(["incomplete", "unpaid", "paused", "incomplete_expired"])(
    "a %s subscription does not activate or touch the account",
    async (status) => {
      vi.mocked(stripe.webhooks.constructEvent).mockReturnValue(
        makeEvent("customer.subscription.created", {
          id: "sub_new",
          status,
          customer: "cus_1",
          items: { data: [{ current_period_end: PERIOD_END_UNIX, price: { id: "price_plan" } }] },
        }) as never,
      );
      expect((await POST(makeRequest())).status).toBe(200);
      expect(userUpdateMany).not.toHaveBeenCalled();
    },
  );
});

describe("invoice.payment_succeeded — renewal refresh (RA-6968)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    userUpdateMany.mockResolvedValue({ count: 1 });
    subscriptionsRetrieve.mockResolvedValue({
      id: "sub_1",
      status: "active",
      items: { data: [{ current_period_start: PERIOD_START_UNIX, current_period_end: PERIOD_END_UNIX, price: { id: "price_plan" } }] },
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  function renewalInvoice() {
    return makeEvent("invoice.payment_succeeded", {
      id: "in_renew",
      period_end: 1_700_000_000,
      // Root invoice.subscription was removed; linkage is under parent.
      parent: { subscription_details: { subscription: "sub_1" } },
    });
  }

  it("refreshes billing dates + credits, resolving the subscription via parent.subscription_details", async () => {
    vi.mocked(stripe.webhooks.constructEvent).mockReturnValue(
      renewalInvoice() as never,
    );

    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    expect(subscriptionsRetrieve).toHaveBeenCalledWith("sub_1");
    expect(userUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "u1", AND: [asRead("sub_1")] },
        // All the dates of the period Stripe bills now, none of the invoice's own:
        // left behind, the stored end would let an older answer put them back.
        data: {
          subscriptionEndsAt: new Date(PERIOD_END_UNIX * 1000),
          nextBillingDate: new Date(PERIOD_END_UNIX * 1000),
          lastBillingDate: new Date(PERIOD_START_UNIX * 1000),
          creditsRemaining: 999999,
          subscriptionStatus: "ACTIVE",
        },
      }),
    );
  });

  it("a renewal of a subscription that names the holder renews it", async () => {
    subscriptionsRetrieve.mockResolvedValue({
      id: "sub_1",
      status: "active",
      metadata: { userId: "u1" },
      items: { data: [{ current_period_end: PERIOD_END_UNIX, price: { id: "price_plan" } }] },
    });
    vi.mocked(stripe.webhooks.constructEvent).mockReturnValue(renewalInvoice() as never);
    expect((await POST(makeRequest())).status).toBe(200);
    expect(userUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "u1", AND: [asRead("sub_1")] },
        data: expect.objectContaining({
          nextBillingDate: new Date(PERIOD_END_UNIX * 1000),
          creditsRemaining: 999999,
        }),
      }),
    );
  });

  it("a renewal of a subscription that names another user changes nothing", async () => {
    subscriptionsRetrieve.mockResolvedValue({
      id: "sub_1",
      status: "active",
      metadata: { userId: "u2" },
      items: { data: [{ current_period_end: PERIOD_END_UNIX, price: { id: "price_plan" } }] },
    });
    vi.mocked(stripe.webhooks.constructEvent).mockReturnValue(renewalInvoice() as never);
    expect((await POST(makeRequest())).status).toBe(200);
    expect(userUpdateMany).not.toHaveBeenCalled();
  });

  it("asks for the delivery again when Stripe can't be read, rather than use the invoice's own old period", async () => {
    subscriptionsRetrieve.mockRejectedValue(new Error("stripe is down"));
    vi.mocked(stripe.webhooks.constructEvent).mockReturnValue(renewalInvoice() as never);
    expect((await POST(makeRequest())).status).toBe(500);
    expect(userUpdateMany.mock.calls.filter(([arg]) => "nextBillingDate" in arg.data)).toEqual([]);
  });

  it("gives no credits for an old invoice paid after the plan ended", async () => {
    subscriptionsRetrieve.mockResolvedValue({
      id: "sub_1",
      status: "canceled",
      items: { data: [{ current_period_end: PERIOD_END_UNIX, price: { id: "price_plan" } }] },
    });
    vi.mocked(stripe.webhooks.constructEvent).mockReturnValue(renewalInvoice() as never);
    expect((await POST(makeRequest())).status).toBe(200);
    expect(userUpdateMany.mock.calls.at(-1)![0].data.creditsRemaining).toBeUndefined();
  });

  it("trial_will_end on a subscription that names its owner stamps only that user", async () => {
    vi.mocked(stripe.webhooks.constructEvent).mockReturnValue(
      makeEvent("customer.subscription.trial_will_end", {
        id: "sub_t",
        customer: "cus_1",
        trial_end: PERIOD_END_UNIX,
        metadata: { userId: "u2" },
      }) as never,
    );
    expect((await POST(makeRequest())).status).toBe(200);
    expect(userUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { stripeCustomerId: "cus_1", id: "u2" } }),
    );
  });

  it("does nothing when the invoice has no subscription linkage", async () => {
    vi.mocked(stripe.webhooks.constructEvent).mockReturnValue(
      makeEvent("invoice.payment_succeeded", {
        id: "in_oneoff",
        period_end: 1_700_000_000,
        parent: { subscription_details: null },
      }) as never,
    );

    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    expect(userUpdateMany).not.toHaveBeenCalled();
  });

  it("grants credits idempotently — a replayed renewal SETS the same 999999 (no increment)", async () => {
    vi.mocked(stripe.webhooks.constructEvent).mockReturnValue(
      renewalInvoice() as never,
    );

    await POST(makeRequest());
    await POST(makeRequest());

    const renewalWrites = userUpdateMany.mock.calls.filter(
      ([arg]) => (arg as { where?: { AND?: { subscriptionId?: string }[] } }).where
        ?.AND?.[0]?.subscriptionId === "sub_1",
    );
    expect(renewalWrites).toHaveLength(2);
    for (const [arg] of renewalWrites) {
      const data = (arg as { data: Record<string, unknown> }).data;
      // Fixed set, not { increment }, so repeated delivery converges.
      expect(data.creditsRemaining).toBe(999999);
    }
  });
});

describe("invoice.payment_failed — dunning PAST_DUE (RA-6968)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    subscriptionsRetrieve.mockResolvedValue({ id: "sub_1", status: "past_due" });
    userUpdateMany.mockResolvedValue({ count: 1 });
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("flips the subscriber to PAST_DUE, resolving the subscription via parent.subscription_details", async () => {
    vi.mocked(stripe.webhooks.constructEvent).mockReturnValue(
      makeEvent("invoice.payment_failed", {
        id: "in_failed",
        parent: { subscription_details: { subscription: "sub_1" } },
      }) as never,
    );

    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    expect(userUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          subscriptionId: "sub_1",
          AND: [asRead("sub_1")],
        },
        data: { subscriptionStatus: "PAST_DUE" },
      }),
    );
  });

  it("does nothing when the failed invoice has no subscription linkage", async () => {
    vi.mocked(stripe.webhooks.constructEvent).mockReturnValue(
      makeEvent("invoice.payment_failed", {
        id: "in_failed_oneoff",
        parent: null,
      }) as never,
    );

    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    expect(userUpdateMany).not.toHaveBeenCalled();
  });
});
