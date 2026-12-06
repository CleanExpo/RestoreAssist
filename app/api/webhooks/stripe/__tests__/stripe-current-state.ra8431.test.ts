/**
 * RA-8431 — a Stripe webhook never decides the account's subscription status
 * from the event's own snapshot or from a literal: it reads the subscription
 * Stripe holds now. Delivery order therefore cannot decide the account.
 *
 * Drives the real POST route. The database and Stripe are in-memory stand-ins:
 * `stripeNow` is what Stripe holds, the event is only what was delivered.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

type Row = Record<string, any>;

const mocks = vi.hoisted(() => ({
  users: [] as Row[],
  webhookEvents: new Map<string, Row>(),
  history: new Map<string, Row>(),
  stripeNow: new Map<string, Row>(),
  readError: null as Error | null,
  // Runs while Stripe is being asked, so a test can change the account row.
  duringRead: null as null | (() => void),
  tellPaymentFailed: vi.fn(async () => {}),
  activationEmail: vi.fn(async () => {}),
}));

vi.mock("@/lib/prisma", () => {
  const matches = (row: Row, where: Row): boolean =>
    Object.entries(where).every(([k, v]) => {
      if (k === "AND") return (v as Row[]).every((w) => matches(row, w));
      if (k === "OR") return (v as Row[]).some((w) => matches(row, w));
      if (v === undefined) return true;
      if (v && typeof v === "object" && "not" in v)
        return row[k] != null && row[k] !== v.not;
      return row[k] === v;
    });
  const apply = (row: Row, data: Row) => {
    for (const [k, v] of Object.entries(data)) {
      if (v === undefined) continue;
      row[k] = v && typeof v === "object" && "increment" in v ? row[k] + v.increment : v;
    }
  };
  const find = async ({ where }: Row) => {
    const row = mocks.users.find((u) => matches(u, where));
    return row ? { ...row } : null;
  };
  const client: Row = {
    user: {
      findFirst: find,
      findUnique: find,
      update: async ({ where, data }: Row) => {
        const row = mocks.users.find((u) => matches(u, where));
        if (!row) throw Object.assign(new Error("no row"), { code: "P2025" });
        apply(row, data);
        return { ...row };
      },
      updateMany: async ({ where, data }: Row) => {
        const rows = mocks.users.filter((u) => matches(u, where));
        rows.forEach((r) => apply(r, data));
        return { count: rows.length };
      },
    },
    stripeWebhookEvent: {
      create: async ({ data }: Row) => {
        if (mocks.webhookEvents.has(data.stripeEventId))
          throw Object.assign(new Error("unique"), { code: "P2002" });
        mocks.webhookEvents.set(data.stripeEventId, { ...data, createdAt: new Date() });
      },
      findUnique: async ({ where }: Row) =>
        mocks.webhookEvents.get(where.stripeEventId) ?? null,
      updateMany: async ({ where, data }: Row) => {
        const row = mocks.webhookEvents.get(where.stripeEventId);
        if (row) Object.assign(row, data);
        return { count: row ? 1 : 0 };
      },
    },
    subscriptionEvent: {
      findUnique: async ({ where }: Row) => mocks.history.get(where.stripeEventId) ?? null,
      create: async ({ data }: Row) => {
        mocks.history.set(data.stripeEventId, { id: data.stripeEventId, ...data });
        return { id: data.stripeEventId };
      },
    },
  };
  client.$transaction = async (work: (tx: unknown) => Promise<unknown>) => {
    const before = [...mocks.history];
    try {
      return await work(client);
    } catch (err) {
      mocks.history.clear();
      for (const [k, v] of before) mocks.history.set(k, v);
      throw err;
    }
  };
  return { prisma: client };
});
vi.mock("@/lib/stripe", async () => {
  const { eventsAsDelivered } = await import(
    "@/lib/billing/__tests__/stripe-events-double"
  );
  const constructEvent = vi.fn();
  return {
    stripe: {
      webhooks: { constructEvent },
      subscriptions: {
        retrieve: vi.fn(async (id: string) => {
          if (mocks.readError) throw mocks.readError;
          const now = structuredClone(mocks.stripeNow.get(id));
          mocks.duringRead?.();
          if (!now) throw Object.assign(new Error("No such subscription"), { code: "resource_missing" });
          return now;
        }),
      },
      events: eventsAsDelivered(constructEvent),
    },
  };
});
vi.mock("next/headers", () => ({
  headers: vi.fn().mockResolvedValue(new Map([["stripe-signature", "sig"]])),
}));
vi.mock("@/lib/email", () => ({
  sendSubscriptionActivatedEmail: mocks.activationEmail,
}));
vi.mock("@/lib/billing/subscription-notice", () => ({
  tellHolderPaymentFailed: mocks.tellPaymentFailed,
  tellHolderSubscriptionEnded: vi.fn(async () => {}),
  queueEndedNotice: vi.fn(async () => {}),
  reportEndedNoticeWithheld: vi.fn(),
}));
process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_secret";

import { POST } from "../route";
import { stripe } from "@/lib/stripe";
import { PRICING_CONFIG } from "@/lib/pricing";

const PERIOD_END = 2_000_000_000;
let n = 0;

function subscription(status: string, over: Row = {}): Row {
  return {
    id: "sub_x",
    status,
    customer: "cus_1",
    metadata: { userId: "u1" },
    items: { data: [{ current_period_end: PERIOD_END, price: { id: "price_other" } }] },
    ...over,
  };
}
const stripeHolds = (status: string, over: Row = {}) => {
  const sub = subscription(status, over);
  mocks.stripeNow.set(sub.id, sub);
};

const created = (status: string, over: Row = {}) => ({
  id: `evt_${++n}`,
  type: "customer.subscription.created",
  data: { object: subscription(status, over) },
});
const updated = (status: string, over: Row = {}) => ({
  id: `evt_${++n}`,
  type: "customer.subscription.updated",
  data: { object: subscription(status, over) },
});
const deleted = () => ({
  id: `evt_${++n}`,
  type: "customer.subscription.deleted",
  data: { object: subscription("canceled") },
});
const failed = () => ({
  id: `evt_${++n}`,
  type: "invoice.payment_failed",
  data: {
    object: { id: "in_1", parent: { subscription_details: { subscription: "sub_x" } } },
  },
});
const checkout = (subscriptionId = "sub_x") => ({
  id: `evt_${++n}`,
  type: "checkout.session.completed",
  data: {
    object: {
      id: "cs_1",
      mode: "subscription",
      customer: "cus_1",
      subscription: subscriptionId,
      metadata: { userId: "u1" },
    },
  },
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

function account(over: Row = {}): Row {
  const row = {
    id: "u1",
    name: "Sam",
    email: "owner@example.com",
    stripeCustomerId: "cus_1",
    subscriptionId: "sub_x",
    subscriptionStatus: "ACTIVE",
    subscriptionEndsAt: null,
    creditsRemaining: 5,
    addonReports: 0,
    signupBonusApplied: false,
    ...over,
  };
  mocks.users.length = 0;
  mocks.users.push(row);
  return row;
}

const trial = () => account({ subscriptionId: null, subscriptionStatus: "TRIAL" });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.webhookEvents.clear();
  mocks.history.clear();
  mocks.stripeNow.clear();
  mocks.readError = null;
  mocks.duringRead = null;
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
});

describe("a late event never overwrites what Stripe holds now (RA-8431)", () => {
  it("finding 1: a late created(active) after unpaid stays EXPIRED, no unlimited credits", async () => {
    const row = account({ subscriptionStatus: "EXPIRED" });
    stripeHolds("unpaid");
    expect(await deliver(created("active"))).toBe(200);
    expect(row.subscriptionStatus).toBe("EXPIRED");
    expect(row.creditsRemaining).toBe(5);
  });

  it("finding 2: checkout completion of a now unpaid subscription records it but does not activate", async () => {
    const row = trial();
    stripeHolds("unpaid");
    expect(await deliver(checkout())).toBe(200);
    expect(row).toMatchObject({
      subscriptionStatus: "EXPIRED",
      subscriptionId: "sub_x",
      subscriptionEndsAt: new Date(PERIOD_END * 1000),
      creditsRemaining: 5,
      addonReports: PRICING_CONFIG.pricing.monthly.signupBonus,
    });
    expect(mocks.activationEmail).not.toHaveBeenCalled();
    expect([...mocks.history.values()][0].eventType).toBe("TIER_CHANGED");
  });

  it("finding 3: a late updated(past_due) after unpaid stays EXPIRED", async () => {
    const row = account({ subscriptionStatus: "EXPIRED" });
    stripeHolds("unpaid");
    expect(await deliver(updated("past_due"))).toBe(200);
    expect(row.subscriptionStatus).toBe("EXPIRED");
  });

  it("finding 4: a late failed invoice leaves a CANCELED account CANCELED", async () => {
    const row = account({ subscriptionStatus: "CANCELED" });
    stripeHolds("canceled");
    expect(await deliver(failed())).toBe(200);
    expect(row.subscriptionStatus).toBe("CANCELED");
    expect(mocks.tellPaymentFailed).toHaveBeenCalledTimes(1);
  });

  it("a failed invoice never turns CANCELED into PAST_DUE, whatever Stripe still reports", async () => {
    const row = account({ subscriptionStatus: "CANCELED" });
    stripeHolds("past_due");
    expect(await deliver(failed())).toBe(200);
    expect(row.subscriptionStatus).toBe("CANCELED");
  });

  it("a late updated(unpaid) after the account recovered stays ACTIVE", async () => {
    const row = account();
    stripeHolds("active");
    expect(await deliver(updated("unpaid"))).toBe(200);
    expect(row.subscriptionStatus).toBe("ACTIVE");
  });

  it.each([
    ["created", () => [created("active"), updated("unpaid")], "unpaid", "EXPIRED"],
    ["checkout", () => [checkout(), updated("unpaid")], "unpaid", "EXPIRED"],
    ["updated", () => [updated("past_due"), updated("unpaid")], "unpaid", "EXPIRED"],
    ["failed invoice", () => [failed(), deleted()], "canceled", "CANCELED"],
  ])("both delivery orders end the same: %s", async (_n, events, now, expected) => {
    for (const reversed of [false, true]) {
      const row = account();
      mocks.history.clear();
      stripeHolds(now);
      const list = events();
      for (const event of reversed ? list.reverse() : list) {
        expect(await deliver(event)).toBe(200);
      }
      expect(row.subscriptionStatus).toBe(expected);
    }
  });
});

describe("a failed Stripe read writes no status and fails the delivery (RA-8431)", () => {
  it.each([
    ["created", () => created("active"), "active", "ACTIVE"],
    ["updated", () => updated("past_due"), "past_due", "PAST_DUE"],
    ["checkout completed", () => checkout(), "active", "ACTIVE"],
    ["payment failed", () => failed(), "past_due", "PAST_DUE"],
  ])("%s: 500, then the redelivery applies it", async (name, make, now, expected) => {
    const row = account({ subscriptionStatus: "TRIAL" });
    stripeHolds(now);
    const event = make();
    mocks.readError = new Error("stripe is down");

    expect(await deliver(event)).toBe(500);
    expect(row.subscriptionStatus).toBe("TRIAL");
    expect(row.creditsRemaining).toBe(5);
    expect(mocks.history.size).toBe(0);
    expect(mocks.webhookEvents.get(event.id)?.status).toBe("FAILED");
    expect(mocks.tellPaymentFailed).not.toHaveBeenCalled();

    mocks.readError = null;
    expect(await deliver(event)).toBe(200);
    expect(row.subscriptionStatus).toBe(expected);
    expect(mocks.webhookEvents.get(event.id)?.status).toBe("COMPLETED");
    expect(mocks.tellPaymentFailed).toHaveBeenCalledTimes(name === "payment failed" ? 1 : 0);
    expect(mocks.activationEmail).toHaveBeenCalledTimes(name === "checkout completed" ? 1 : 0);
  });
});

describe("the account changing while Stripe is being read (RA-8431)", () => {
  it.each([
    ["created", () => created("active"), "active"],
    ["updated", () => updated("past_due"), "past_due"],
    ["checkout completed", () => checkout(), "active"],
    ["payment failed", () => failed(), "past_due"],
  ])("%s: the older reading is not written and the delivery is retried", async (_n, make, now) => {
    const row = account({ subscriptionStatus: "TRIAL" });
    stripeHolds(now);
    mocks.duringRead = () => {
      row.subscriptionStatus = "EXPIRED";
    };
    const event = make();
    expect(await deliver(event)).toBe(500);
    expect(row.subscriptionStatus).toBe("EXPIRED");
    expect(mocks.webhookEvents.get(event.id)?.status).toBe("FAILED");
  });

  it.each([
    ["created", () => created("active")],
    ["checkout completed", () => checkout()],
  ])("%s: another delivery that already wrote the same answer is no conflict", async (_n, make) => {
    const row = trial();
    stripeHolds("active");
    mocks.duringRead = () => {
      Object.assign(row, { subscriptionStatus: "ACTIVE", subscriptionId: "sub_x" });
    };
    expect(await deliver(make())).toBe(200);
    expect(row).toMatchObject({ subscriptionStatus: "ACTIVE", creditsRemaining: 999999 });
  });
});

describe("holder and owner rules with the current reading (RA-8431)", () => {
  it.each(["incomplete", "unpaid", "canceled"])(
    "created for a %s subscription the account does not hold changes nothing",
    async (status) => {
      const row = trial();
      stripeHolds(status);
      expect(await deliver(created("active"))).toBe(200);
      expect(row).toMatchObject({ subscriptionStatus: "TRIAL", subscriptionId: null });
    },
  );

  it("created for the held subscription that is now unpaid expires it and records why", async () => {
    const row = account();
    stripeHolds("unpaid");
    expect(await deliver(created("active"))).toBe(200);
    expect(row.subscriptionStatus).toBe("EXPIRED");
    expect(mocks.history.size).toBe(1);
  });

  it("created takes the plan from a subscription Stripe now reads as running", async () => {
    const row = trial();
    stripeHolds("active");
    expect(await deliver(created("incomplete"))).toBe(200);
    expect(row).toMatchObject({
      subscriptionStatus: "ACTIVE",
      subscriptionId: "sub_x",
      creditsRemaining: 999999,
    });
  });

  it.each([
    ["a dead checkout over a running plan", "canceled", "ACTIVE"],
    ["an unpaid checkout over a running plan", "unpaid", "ACTIVE"],
    ["a dead checkout over an ended plan", "canceled", "EXPIRED"],
  ])("%s never replaces the subscription the account holds", async (_n, now, stored) => {
    const row = account({ subscriptionId: "sub_new", subscriptionStatus: stored });
    stripeHolds(now);
    expect(await deliver(checkout("sub_x"))).toBe(200);
    expect(row).toMatchObject({
      subscriptionId: "sub_new",
      subscriptionStatus: stored,
      addonReports: PRICING_CONFIG.pricing.monthly.signupBonus,
    });
    expect(mocks.history.size).toBe(0);
    expect(mocks.activationEmail).not.toHaveBeenCalled();
  });

  it("an unfinished checkout for a new subscription is recorded over an ended one", async () => {
    const row = account({ subscriptionId: "sub_old", subscriptionStatus: "CANCELED" });
    stripeHolds("incomplete");
    expect(await deliver(checkout())).toBe(200);
    expect(row).toMatchObject({ subscriptionId: "sub_x", subscriptionStatus: "EXPIRED" });
  });

  it("a trialing checkout of a price that is not the base plan changes no status", async () => {
    const row = trial();
    stripeHolds("trialing");
    expect(await deliver(checkout())).toBe(200);
    expect(row).toMatchObject({
      subscriptionStatus: "TRIAL",
      subscriptionId: "sub_x",
      creditsRemaining: 5,
    });
  });

  it.each([
    ["updated", () => updated("active")],
    ["payment failed", () => failed()],
    ["created", () => created("active", { metadata: {} })],
  ])("%s: a subscription Stripe now names another owner for never activates", async (_n, make) => {
    const row = account({ subscriptionStatus: "EXPIRED" });
    stripeHolds("active", { metadata: { userId: "u2" } });
    expect(await deliver(make())).toBe(200);
    expect(row.subscriptionStatus).toBe("EXPIRED");
  });

  it("an invoice for a subscription nobody holds asks Stripe nothing", async () => {
    account({ subscriptionId: "sub_other" });
    expect(await deliver(failed())).toBe(200);
    expect(stripe.subscriptions.retrieve).not.toHaveBeenCalled();
  });
});
