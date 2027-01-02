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
  // A read failure for one subscription id only.
  readErrorFor: new Map<string, Error>(),
  // Runs while one subscription id is being read from Stripe.
  duringReadOf: new Map<string, () => void>(),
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
    row.updatedAt = Symbol("written");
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
      findUnique: async ({ where }: Row) => {
        return mocks.history.get(where.stripeEventId) ?? null;
      },
      findMany: async ({ where }: Row) =>
        [...mocks.history.values()].filter((row) => row.userId === where.userId && where.eventType.in.includes(row.eventType)),
      create: async ({ data }: Row) => {
        if (data.stripeEventId && mocks.history.has(data.stripeEventId))
          throw Object.assign(new Error("unique"), { code: "P2002" });
        // One with no event of Stripe's is a row of its own.
        const id = data.stripeEventId ?? `own-${mocks.history.size}`;
        mocks.history.set(id, { id, createdAt: new Date(), ...data });
        return { id };
      },
    },
  };
  client.$transaction = async (work: (tx: unknown) => Promise<unknown>) => {
    const before = [...mocks.history];
    const people = mocks.users.map((row) => ({ ...row }));
    try {
      return await work(client);
    } catch (err) {
      mocks.history.clear();
      for (const [k, v] of before) mocks.history.set(k, v);
      mocks.users.forEach((row, i) => Object.assign(row, people[i]));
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
      invoices: {
        retrieve: vi.fn(async (id: string) => ({ id, status: "open", amount_due: 9900, currency: "aud" })),
      },
      subscriptions: {
        retrieve: vi.fn(async (id: string) => {
          if (mocks.readError) throw mocks.readError;
          const failure = mocks.readErrorFor.get(id);
          if (failure) throw failure;
          mocks.duringReadOf.get(id)?.();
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
vi.mock("@/lib/billing/subscription-receipt", () => ({
  queueReceipt: vi.fn(async () => {}),
  sendReceipt: mocks.activationEmail,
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
    updatedAt: Symbol("made"),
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
  mocks.readErrorFor.clear();
  mocks.duringReadOf.clear();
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
      // Round 3 ruling: a checkout that activates nothing grants no bonus.
      addonReports: 0,
      signupBonusApplied: false,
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
  ])("%s: an account that won't hold still gets nothing written, and Stripe sends it again", async (_n, make, now) => {
    const row = account({ subscriptionStatus: "TRIAL" });
    stripeHolds(now);
    mocks.duringRead = () => {
      row.subscriptionStatus = "EXPIRED";
      row.updatedAt = Symbol("written");
    };
    const event = make();
    expect(await deliver(event)).toBe(500);
    expect(row.subscriptionStatus).toBe("EXPIRED");
    expect(mocks.webhookEvents.get(event.id)?.status).toBe("FAILED");
    expect(mocks.history.size).toBe(0);
  });

  it.each([
    ["updated", () => updated("past_due")],
    ["payment failed", () => failed()],
  ])("%s: a payment that fails and recovers meanwhile is asked about again, not undone", async (_n, make) => {
    const row = account();
    stripeHolds("past_due");
    // ACTIVE again by the time Stripe's older answer is back: it looks as it did.
    mocks.duringRead = () => {
      row.updatedAt = Symbol("written");
      stripeHolds("active");
      mocks.duringRead = null;
    };
    expect(await deliver(make())).toBe(200);
    expect(row.subscriptionStatus).toBe("ACTIVE");
    expect(stripe.subscriptions.retrieve).toHaveBeenCalledTimes(2);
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
      // Round 3 ruling: the held plan's own checkout grants the bonus, not this one.
      addonReports: 0,
      signupBonusApplied: false,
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

describe("which subscription takes the account (RA-8431 round 2)", () => {
  const OLDER = 1_700_000_000;
  const NEWER = 1_700_100_000;

  it.each([
    ["created", () => created("active", { created: OLDER })],
    ["checkout completed", () => checkout("sub_x")],
  ])("%s: an older running subscription never replaces a newer running one the account holds", async (_n, make) => {
    const row = account({ subscriptionId: "sub_new", subscriptionStatus: "ACTIVE" });
    stripeHolds("active", { created: OLDER });
    stripeHolds("active", { id: "sub_new", created: NEWER });
    expect(await deliver(make())).toBe(200);
    expect(row).toMatchObject({ subscriptionId: "sub_new", subscriptionStatus: "ACTIVE" });
    expect(mocks.history.size).toBe(0);
    expect(mocks.activationEmail).not.toHaveBeenCalled();
  });

  it.each([
    ["created", () => created("active", { created: NEWER })],
    ["checkout completed", () => checkout("sub_x")],
  ])("%s: re-subscribing after a cancel takes the account", async (_n, make) => {
    const row = account({ subscriptionId: "sub_old", subscriptionStatus: "CANCELED" });
    stripeHolds("canceled", { id: "sub_old", created: OLDER });
    stripeHolds("active", { created: NEWER });
    expect(await deliver(make())).toBe(200);
    expect(row).toMatchObject({ subscriptionId: "sub_x", subscriptionStatus: "ACTIVE" });
  });

  it.each([
    ["created", () => created("active", { created: NEWER })],
    ["checkout completed", () => checkout("sub_x")],
  ])("%s: re-subscribing after the old subscription is gone from Stripe takes the account", async (_n, make) => {
    const row = account({ subscriptionId: "sub_gone", subscriptionStatus: "EXPIRED" });
    stripeHolds("active", { created: NEWER });
    expect(await deliver(make())).toBe(200);
    expect(row).toMatchObject({ subscriptionId: "sub_x", subscriptionStatus: "ACTIVE" });
  });

  it.each([
    ["created", () => created("active", { created: NEWER })],
    ["checkout completed", () => checkout("sub_x")],
  ])("%s: a newer running subscription (plan change) takes the account from an older running one", async (_n, make) => {
    const row = account({ subscriptionId: "sub_old", subscriptionStatus: "ACTIVE" });
    stripeHolds("active", { id: "sub_old", created: OLDER });
    stripeHolds("active", { created: NEWER });
    expect(await deliver(make())).toBe(200);
    expect(row).toMatchObject({ subscriptionId: "sub_x", subscriptionStatus: "ACTIVE" });
  });

  it.each([
    ["created", () => created("active", { created: NEWER })],
    ["checkout completed", () => checkout("sub_x")],
  ])("%s: a failed read of the held subscription fails the delivery and writes nothing", async (_n, make) => {
    const row = account({ subscriptionId: "sub_old", subscriptionStatus: "ACTIVE" });
    stripeHolds("active", { id: "sub_old", created: OLDER });
    stripeHolds("active", { created: NEWER });
    mocks.readErrorFor.set("sub_old", new Error("stripe is down"));
    const event = make();
    expect(await deliver(event)).toBe(500);
    expect(row).toMatchObject({ subscriptionId: "sub_old", subscriptionStatus: "ACTIVE" });
    expect(mocks.history.size).toBe(0);
    expect(mocks.webhookEvents.get(event.id)?.status).toBe("FAILED");

    mocks.readErrorFor.clear();
    expect(await deliver(event)).toBe(200);
    expect(row).toMatchObject({ subscriptionId: "sub_x", subscriptionStatus: "ACTIVE" });
  });

  it.each([
    ["created", () => created("active", { created: OLDER })],
    ["checkout completed", () => checkout("sub_x")],
  ])("%s: two running subscriptions created at the same time keep the held one", async (_n, make) => {
    const row = account({ subscriptionId: "sub_new", subscriptionStatus: "ACTIVE" });
    stripeHolds("active", { created: OLDER });
    stripeHolds("active", { id: "sub_new", created: OLDER });
    expect(await deliver(make())).toBe(200);
    expect(row.subscriptionId).toBe("sub_new");
  });

  // Declared decision: a held subscription Stripe reads as not running (past
  // due, unpaid) gives way to any running one, even an older one, so the
  // account follows a plan that is being paid.
  it.each([
    ["created", "past_due", () => created("active", { created: OLDER })],
    ["checkout completed", "unpaid", () => checkout("sub_x")],
  ])("%s: a running subscription takes the account from a held one Stripe reads as %s", async (_n, heldStatus, make) => {
    const row = account({ subscriptionId: "sub_new", subscriptionStatus: "PAST_DUE" });
    stripeHolds("active", { created: OLDER });
    stripeHolds(heldStatus, { id: "sub_new", created: NEWER });
    expect(await deliver(make())).toBe(200);
    expect(row).toMatchObject({ subscriptionId: "sub_x", subscriptionStatus: "ACTIVE" });
  });

  it.each([
    ["created", () => created("active", { created: OLDER })],
    ["checkout completed", () => checkout("sub_x")],
  ])("%s: the decision follows Stripe, not the stored status (held newer and running, stored CANCELED)", async (_n, make) => {
    const row = account({ subscriptionId: "sub_new", subscriptionStatus: "CANCELED" });
    stripeHolds("active", { created: OLDER });
    stripeHolds("active", { id: "sub_new", created: NEWER });
    expect(await deliver(make())).toBe(200);
    expect(row).toMatchObject({ subscriptionId: "sub_new", subscriptionStatus: "CANCELED" });
  });

  it.each([
    ["created", () => created("active", { created: NEWER })],
    ["checkout completed", () => checkout("sub_x")],
  ])("%s: the account moving to another subscription during the held read is not overwritten", async (_n, make) => {
    const row = account({ subscriptionId: "sub_old", subscriptionStatus: "ACTIVE" });
    stripeHolds("active", { id: "sub_old", created: OLDER });
    stripeHolds("active", { created: NEWER });
    stripeHolds("active", { id: "sub_other", created: NEWER + 1 });
    mocks.duringReadOf.set("sub_old", () => {
      row.subscriptionId = "sub_other";
      row.updatedAt = Symbol("written");
    });
    // Decided again, against the one it holds now.
    expect(await deliver(make())).toBe(200);
    expect(row.subscriptionId).toBe("sub_other");
    expect(stripe.subscriptions.retrieve).toHaveBeenCalledWith("sub_other");
  });
});

describe("the signup bonus comes only with activation (RA-8431 round 3)", () => {
  const BONUS = PRICING_CONFIG.pricing.monthly.signupBonus;
  const OLDER = 1_700_000_000;
  const NEWER = 1_700_100_000;
  const basePlan = {
    items: {
      data: [{ current_period_end: PERIOD_END, price: { id: PRICING_CONFIG.prices.monthly } }],
    },
  };

  it("a trialing checkout of a price that is not the base plan keeps TRIAL and gains no bonus", async () => {
    const row = trial();
    stripeHolds("trialing");
    expect(await deliver(checkout())).toBe(200);
    expect(row).toMatchObject({
      subscriptionStatus: "TRIAL",
      addonReports: 0,
      signupBonusApplied: false,
    });
  });

  it("an unpaid checkout gains no bonus", async () => {
    const row = trial();
    stripeHolds("unpaid");
    expect(await deliver(checkout())).toBe(200);
    expect(row).toMatchObject({
      subscriptionStatus: "EXPIRED",
      addonReports: 0,
      signupBonusApplied: false,
    });
  });

  it("an old checkout held back by a newer running plan gains no bonus", async () => {
    const row = account({ subscriptionId: "sub_new", subscriptionStatus: "ACTIVE" });
    stripeHolds("active", { created: OLDER });
    stripeHolds("active", { id: "sub_new", created: NEWER });
    expect(await deliver(checkout("sub_x"))).toBe(200);
    expect(row).toMatchObject({
      subscriptionId: "sub_new",
      addonReports: 0,
      signupBonusApplied: false,
    });
  });

  it("an activating checkout gains the bonus once; a second activating checkout adds nothing", async () => {
    const row = trial();
    stripeHolds("active");
    expect(await deliver(checkout())).toBe(200);
    expect(row).toMatchObject({
      subscriptionStatus: "ACTIVE",
      addonReports: BONUS,
      signupBonusApplied: true,
    });
    expect(await deliver(checkout())).toBe(200);
    expect(row.addonReports).toBe(BONUS);
  });

  it("a base-plan trialing checkout activates and gains the bonus", async () => {
    const row = trial();
    stripeHolds("trialing", basePlan);
    expect(await deliver(checkout())).toBe(200);
    expect(row).toMatchObject({
      subscriptionStatus: "ACTIVE",
      addonReports: BONUS,
      signupBonusApplied: true,
    });
  });

  it("after an unpaid checkout, a later paid checkout gains the bonus once", async () => {
    const row = trial();
    stripeHolds("unpaid");
    expect(await deliver(checkout())).toBe(200);
    expect(row.addonReports).toBe(0);
    stripeHolds("active");
    expect(await deliver(checkout())).toBe(200);
    expect(row).toMatchObject({
      subscriptionStatus: "ACTIVE",
      addonReports: BONUS,
      signupBonusApplied: true,
    });
    expect(await deliver(checkout())).toBe(200);
    expect(row.addonReports).toBe(BONUS);
  });
});

describe("when a subscription began is on record once, whichever event says so first", () => {
  const starts = () =>
    [...mocks.history.values()]
      .filter((row: Row) => /ACTIVATED/.test(row.eventType))
      .map((row: Row) => [row.eventType, row.payload.subscriptionId]);

  it.each([
    ["created, then checkout", () => [created("active"), checkout()]],
    ["checkout, then created", () => [checkout(), created("active")]],
    ["created alone, from a subscription made in Stripe", () => [created("active")]],
    ["updated alone, once it is paid", () => [updated("active")]],
    ["the same event sent again", () => { const event = created("active"); return [event, event, created("active")]; }],
  ])("%s", async (_what, events) => {
    account({ subscriptionId: _what.startsWith("updated") ? "sub_x" : null, subscriptionStatus: "TRIAL" });
    stripeHolds("active");
    for (const event of events()) expect(await deliver(event)).toBe(200);
    expect(mocks.users[0].subscriptionStatus).toBe("ACTIVE");
    expect(starts()).toEqual([["SUBSCRIPTION_ACTIVATED", "sub_x"]]);
  });

  it("counts one start when Stripe's own event is saved while the checkout is", async () => {
    account({ subscriptionId: null, subscriptionStatus: "TRIAL" });
    stripeHolds("active");
    // Stripe's own event is saved whole between the checkout's read and its write.
    mocks.duringRead = () => {
      mocks.duringRead = null;
      Object.assign(mocks.users[0], { subscriptionStatus: "ACTIVE", subscriptionId: "sub_x" });
      mocks.history.set("evt_created", {
        id: "evt_created", stripeEventId: "evt_created", userId: "u1", createdAt: new Date(),
        eventType: "SUBSCRIPTION_ACTIVATED",
        payload: { subscriptionId: "sub_x", previousStatus: "TRIAL", status: "ACTIVE" },
      });
    };
    expect(await deliver(checkout())).toBe(200);
    expect(starts()).toEqual([["SUBSCRIPTION_ACTIVATED", "sub_x"]]);
    // What was bought is still on record, as a change and not another start.
    expect([...mocks.history.values()].map((row: Row) => row.eventType)).toContain("TIER_CHANGED");
  });

  it("keeps no start for a checkout whose account couldn't be saved, and one once it can", async () => {
    account({ subscriptionId: null, subscriptionStatus: "TRIAL" });
    stripeHolds("active");
    const event = checkout();
    // The account changes while Stripe is being read, so the save is refused.
    mocks.duringRead = () =>
      void Object.assign(mocks.users[0], { subscriptionStatus: "CANCELED", updatedAt: Symbol("written") });
    expect(await deliver(event)).toBe(500);
    expect([...mocks.history.keys()]).toEqual([]);
    mocks.duringRead = null;
    mocks.users[0].subscriptionStatus = "TRIAL";
    expect(await deliver(event)).toBe(200);
    expect(mocks.users[0]).toMatchObject({ subscriptionStatus: "ACTIVE", subscriptionId: "sub_x" });
    expect(starts()).toEqual([["SUBSCRIPTION_ACTIVATED", "sub_x"]]);
  });

  it("says a customer came back when their last one had ended", async () => {
    account({ subscriptionId: "sub_old", subscriptionStatus: "CANCELED" });
    stripeHolds("active");
    expect(await deliver(created("active"))).toBe(200);
    expect(starts()).toEqual([["SUBSCRIPTION_REACTIVATED", "sub_x"]]);
  });

  it("records no start for a renewal, or a payment that catches up", async () => {
    for (const subscriptionStatus of ["ACTIVE", "PAST_DUE"]) {
      account({ subscriptionStatus });
      stripeHolds("active");
      expect(await deliver(updated("active"))).toBe(200);
    }
    expect(starts()).toEqual([]);
  });
});

describe("an end a failed payment was first to write", () => {
  const ends = () =>
    [...mocks.history.values()].filter((row: Row) => row.payload?.stripeStatus === "unpaid").map((row: Row) => row.payload);

  it.each(["ACTIVE", "PAST_DUE"])("is on record for one who was %s, though Stripe's own event then changes nothing", async (before) => {
    account({ subscriptionStatus: before });
    stripeHolds("unpaid");
    expect(await deliver(failed())).toBe(200);
    expect(await deliver(updated("unpaid"))).toBe(200);
    expect(mocks.users[0].subscriptionStatus).toBe("EXPIRED");
    expect(ends()).toEqual([expect.objectContaining({ previousStatus: before, subscriptionId: "sub_x" })]);
  });

  it("is followed by the start of the next, when it is paid after all", async () => {
    account();
    stripeHolds("active");
    mocks.users[0].subscriptionStatus = "TRIAL";
    await deliver(created("active"));
    stripeHolds("unpaid");
    await deliver(failed());
    stripeHolds("active");
    await deliver(updated("active"));
    const turns = [...mocks.history.values()].map((row: Row) => [row.eventType, row.payload?.previousStatus]);
    expect(turns).toContainEqual(["SUBSCRIPTION_ACTIVATED", "TRIAL"]);
    expect(turns).toContainEqual(["TIER_CHANGED", "ACTIVE"]);
    expect(turns).toContainEqual(["SUBSCRIPTION_REACTIVATED", "EXPIRED"]);
  });
});
