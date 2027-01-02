import type Stripe from "stripe";
import { describe, expect, it, vi } from "vitest";
import { PRICING_CONFIG } from "@/lib/pricing";

vi.mock("@/lib/stripe", () => ({ stripe: {} }));

import { accountFromStripe } from "../account-from-stripe";

const END = 1_900_000_000;
const sub = (id: string, status: string, created: number, extra: object = {}) => ({
  id,
  status,
  created,
  customer: "cus_1",
  metadata: { userId: "u1" },
  items: {
    data: [
      {
        price: { id: PRICING_CONFIG.prices.monthly, recurring: { interval: "month" } },
        current_period_start: END - 86_400,
        current_period_end: END,
      },
    ],
  },
  ...extra,
});
const account = { id: "u1", subscriptionId: "sub_old", stripeCustomerId: "cus_1" };
/** A Stripe that gives one subscription a page. */
const client = (...all: ReturnType<typeof sub>[]) => ({
  subscriptions: {
    list: vi.fn(async ({ starting_after }: { starting_after?: string }) => {
      const at = starting_after ? all.findIndex(({ id }) => id === starting_after) + 1 : 0;
      return { data: all.slice(at, at + 1), has_more: at + 1 < all.length };
    }),
  } as unknown as Stripe["subscriptions"],
  products: {
    retrieve: vi.fn(async (id: string) => ({ id, metadata: id === "prod_seat" ? { sku: "TECHNICIAN_SEATS" } : {} })),
  } as unknown as Stripe["products"],
});
const put = async (...all: ReturnType<typeof sub>[]) => (await accountFromStripe(account, client(...all)))?.data;

describe("putting an account right from Stripe", () => {
  it("goes by the plan that runs, past a newer seat and a newer plan that ended", async () => {
    expect(
      await put(
        sub("sub_seat", "active", 9, { metadata: { userId: "u1", type: "technician_seats_addon" } }),
        sub("sub_ended", "canceled", 8),
        sub("sub_plan", "active", 1),
      ),
    ).toMatchObject({
      subscriptionId: "sub_plan",
      subscriptionStatus: "ACTIVE",
      subscriptionEndsAt: new Date(END * 1000),
      creditsRemaining: 999999,
    });
  });

  it("keeps a late plan late, with its credits as they are", async () => {
    const data = await put(sub("sub_ended", "canceled", 8), sub("sub_late", "past_due", 1));
    expect(data).toMatchObject({ subscriptionId: "sub_late", subscriptionStatus: "PAST_DUE" });
    expect(data?.creditsRemaining).toBeUndefined();
  });

  it("takes the credits when every plan has ended", async () => {
    expect(await put(sub("sub_a", "canceled", 1), sub("sub_b", "canceled", 2))).toMatchObject({
      subscriptionId: "sub_b",
      subscriptionStatus: "CANCELED",
      creditsRemaining: 0,
    });
  });

  it("changes nothing for only a seat, somebody else's plan, or no subscription", async () => {
    expect(await put(sub("sub_seat", "active", 9, { metadata: { userId: "u1", sku: "TECHNICIAN_SEATS" } }))).toBeUndefined();
    expect(await put(sub("sub_theirs", "active", 9, { metadata: { userId: "u2" } }))).toBeUndefined();
    expect(await put()).toBeUndefined();
  });

  it("never takes for the plan a seat that only its product says is one", async () => {
    const seat = sub("sub_seat", "active", 9, {
      metadata: {},
      items: { data: [{ price: { id: "price_seat", product: "prod_seat" } }] },
    });
    expect(await put(seat)).toBeUndefined();
  });

  it("starts the month's reports again for another subscription, and only then", async () => {
    expect(await put(sub("sub_new", "active", 1))).toMatchObject({ monthlyReportsUsed: 0, monthlyResetDate: expect.any(Date) });
    expect(await put(sub("sub_old", "active", 1))).not.toHaveProperty("monthlyReportsUsed");
  });
});
