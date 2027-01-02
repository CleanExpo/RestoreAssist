/**
 * RA-8705 — a failed renewal and an ended subscription each tell the account
 * holder once.
 *
 * Drives the real POST route, the real notice owner, the real email ledger and
 * the real senders. Only the database, Stripe and the last email call are
 * stand-ins, so "exactly one email" counts what would leave the building.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  send: vi.fn(),
  reportError: vi.fn(),
  users: [] as any[],
  // RA-8711: runs just before the conditional user write, so a test can
  // change the row between the downgrade's read and its write.
  beforeUserUpdate: null as null | (() => void),
  // Set to make the next holder read OUTSIDE a transaction fail, once.
  failNextRead: false,
  webhookRetries: vi.fn(async () => 0),
  retrieveSubscription: vi.fn(),
  // RA-8431: what Stripe holds while a delivery is being handled. The retry
  // job's own reads go to retrieveSubscription.
  stripeNow: null as null | Record<string, unknown>,
  /** What Stripe says of the invoice now, over what the event said. */
  invoiceNow: null as Record<string, unknown> | Error | null,
  ledger: new Map<string, any>(),
  notifications: new Map<string, any>(),
  webhookEvents: new Map<string, any>(),
  subscriptionEvents: new Map<string, any>(),
}));

vi.mock("@/lib/prisma", () => {
  const unique = () => Object.assign(new Error("unique"), { code: "P2002" });
  // RA-8711: the RA-8707 downgrade writes with `AND: [{ subscriptionId }]`
  // and expects P2025 when no row matches, so the mock answers both.
  const matches = (row: any, where: any): boolean =>
    Object.entries(where).every(([k, v]: [string, any]) => {
      if (k === "AND") return (v as any[]).every((w) => matches(row, w));
      if (k === "OR") return (v as any[]).some((w) => matches(row, w));
      if (v && typeof v === "object" && "gt" in v) return row[k] > v.gt;
      // Prisma `not` on a nullable column: NULL never matches (SQL semantics).
      if (v && typeof v === "object" && "not" in v)
        return row[k] != null && row[k] !== v.not;
      return row[k] === v;
    });
  const pick = (where: any) => mocks.users.filter((u) => matches(u, where));
  let open = false;
  const table = (rows: Map<string, any>, key: string) => {
    const insert = (data: any) => {
      const id = data[key] ?? `auto-${rows.size}`;
      if (rows.has(id)) throw unique();
      const row = {
        id,
        createdAt: new Date(),
        updatedAt: new Date(),
        resolvedAt: null,
        ...data,
      };
      rows.set(id, row);
      return row;
    };
    return {
      create: async ({ data }: any) => insert(data),
      findUnique: async ({ where }: any) => rows.get(where[key]) ?? null,
      findMany: async ({ where, orderBy, take }: any) => {
        const [[by, direction]] = Object.entries(orderBy) as [string, string][];
        const sign = direction === "asc" ? 1 : -1;
        return [...rows.values()]
          .filter((r) => matches(r, where))
          .sort((a, b) => (a[by] < b[by] ? -sign : a[by] > b[by] ? sign : 0))
          .slice(0, take)
          .map((r) => ({ ...r }));
      },
      upsert: async ({ where, create }: any) =>
        rows.get(where[key]) ?? insert(create),
      updateMany: async ({ where, data }: any) => {
        const row = rows.get(where[key]);
        if (!row || !matches(row, where)) return { count: 0 };
        const { attemptCount, ...rest } = data;
        Object.assign(row, rest, { updatedAt: new Date() });
        if (attemptCount) row.attemptCount += attemptCount.increment;
        return { count: 1 };
      },
    };
  };
  const client: any = {
      user: {
        findFirst: async ({ where }: any) => pick(where)[0] ?? null,
        // RA-8708: the retry job finds an account by its address, any case.
        findMany: async ({ where }: any) =>
          mocks.users.filter(
            (u) =>
              String(u.email).toLowerCase() ===
              String(where.email.equals).toLowerCase(),
          ),
        findUnique: async ({ where }: any) => {
          if (mocks.failNextRead && !open) {
            mocks.failNextRead = false;
            throw new Error("database connection lost");
          }
          return pick(where)[0] ?? null;
        },
        updateMany: async ({ where, data }: any) => {
          const rows = pick(where);
          rows.forEach((r) => Object.assign(r, data));
          return { count: rows.length };
        },
        update: async ({ where, data }: any) => {
          mocks.beforeUserUpdate?.();
          const row = pick(where)[0];
          if (!row) throw Object.assign(new Error("no row"), { code: "P2025" });
          return Object.assign(row, data);
        },
      },
      outboundEmailDelivery: table(mocks.ledger, "idempotencyKey"),
      notification: table(mocks.notifications, "id"),
      stripeWebhookEvent: table(mocks.webhookEvents, "stripeEventId"),
      subscriptionEvent: table(mocks.subscriptionEvents, "stripeEventId"),
      featureEntitlement: { upsert: async () => ({}) },
  };
  // A throw puts the history and ledger rows back, as a real transaction would.
  // While one is open, those tables and the user table answer only through its
  // own client: work done through the outer client would not be rolled back.
  const inTransaction = ["user", "subscriptionEvent", "outboundEmailDelivery"];
  client.$transaction = async (work: (tx: unknown) => Promise<unknown>) => {
    const rolledBack = [mocks.subscriptionEvents, mocks.ledger].map(
      (rows) => [rows, [...rows]] as const,
    );
    open = true;
    try {
      return await work(
        Object.fromEntries(inTransaction.map((name) => [name, client[name]])),
      );
    } catch (err) {
      for (const [rows, before] of rolledBack) {
        rows.clear();
        for (const [key, row] of before) rows.set(key, row);
      }
      throw err;
    } finally {
      open = false;
    }
  };
  return {
    prisma: new Proxy(client, {
      get(target, table) {
        if (open && inTransaction.includes(table as string)) {
          throw new Error(`${String(table)} used outside the open transaction`);
        }
        return target[table];
      },
    }),
  };
});
vi.mock("@/lib/stripe", async () => {
  const { eventsAsDelivered } = await import(
    "@/lib/billing/__tests__/stripe-events-double"
  );
  const constructEvent = vi.fn();
  return {
    stripe: {
      webhooks: { constructEvent },
      customers: {
        retrieve: vi.fn(async () => ({ email: "owner@example.com" })),
      },
      subscriptions: {
        retrieve: (...args: unknown[]) =>
          mocks.stripeNow
            ? Promise.resolve(mocks.stripeNow)
            : mocks.retrieveSubscription(...args),
      },
      // The invoice as it is now: as the event had it, unless a test says otherwise.
      invoices: {
        retrieve: vi.fn(async () => {
          if (mocks.invoiceNow instanceof Error) throw mocks.invoiceNow;
          const delivered = constructEvent.mock.results.at(-1)?.value.data.object;
          return { ...delivered, ...mocks.invoiceNow };
        }),
      },
      events: eventsAsDelivered(constructEvent),
    },
  };
});
// The scheduled retry job is driven for real; only its caller checks, its run
// log and the other thing it retries are stand-ins.
vi.mock("@/lib/cron/auth", () => ({ verifyCronAuth: () => null }));
vi.mock("@/lib/cron/cron-slots", () => ({
  gateScheduledCall: async () => null,
}));
vi.mock("@/lib/cron/runner", () => ({
  runCronJob: async (_name: string, handler: () => Promise<unknown>) => {
    try {
      return { status: "completed", ...((await handler()) as object) };
    } catch (error) {
      return { status: "failed", error: String(error) };
    }
  },
}));
vi.mock("@/lib/jobs/webhook-queue", async (original) => ({
  ...(await original<object>()),
  retryFailedEvents: () => mocks.webhookRetries(),
}));
vi.mock("next/headers", () => ({
  headers: vi.fn().mockResolvedValue(new Map([["stripe-signature", "sig"]])),
}));
vi.mock("@/lib/email/send-transactional", () => ({
  sendTransactionalEmail: (...args: unknown[]) => mocks.send(...args),
  EMAIL_SEND_TIMEOUT_MS: 10_000,
}));
vi.mock("@/lib/observability", () => ({
  reportError: (...args: unknown[]) => mocks.reportError(...args),
}));

import { POST } from "../route";
import { GET as retryJob } from "@/app/api/cron/retry-failed-webhooks/route";
import { stripe } from "@/lib/stripe";
import { PRICING_CONFIG } from "@/lib/pricing";

const env = { ...process.env };
// 13:30 UTC on 30 November is already 1 December in Sydney (UTC+11), and still
// 30 November in UTC and in Brisbane, so no test machine can hide the zone.
const NOW = new Date("2026-11-30T13:30:00Z");
let eventNumber = 0;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_placeholder";
  process.env.MAILTRAP_API_KEY = "mt_test_placeholder";
  process.env.SENDER_EMAIL = "Restore Assist <noreply@restoreassist.app>";
  process.env.NEXT_PUBLIC_APP_URL = "https://restoreassist.app";
  mocks.send.mockReset();
  mocks.send.mockResolvedValue({ data: { id: "msg_1" }, error: null });
  mocks.reportError.mockReset();
  mocks.failNextRead = false;
  mocks.invoiceNow = null;
  mocks.webhookRetries.mockReset();
  mocks.webhookRetries.mockResolvedValue(0);
  mocks.retrieveSubscription.mockReset();
  mocks.retrieveSubscription.mockImplementation(async (id: string) => ({
    id,
    status: "canceled",
    metadata: { userId: "u1" },
    items: { data: [{ price: { id: PRICING_CONFIG.prices.monthly } }] },
  }));
  for (const rows of [
    mocks.ledger,
    mocks.notifications,
    mocks.webhookEvents,
    mocks.subscriptionEvents,
  ]) {
    rows.clear();
  }
  mocks.users.length = 0;
  mocks.users.push(holder());
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation(() => {});
  }
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  process.env = { ...env };
});

function holder(over: Record<string, unknown> = {}) {
  return {
    id: "u1",
    name: "Sam",
    email: "owner@example.com",
    subscriptionId: "sub_1",
    subscriptionPlan: "Monthly Plan",
    subscriptionStatus: "ACTIVE",
    subscriptionEndsAt: new Date("2027-01-15T00:00:00Z"),
    lifetimeAccess: null,
    ...over,
  };
}

function failed(over: Record<string, any> = {}, metadata: any = { userId: "u1" }) {
  return {
    id: `evt_${++eventNumber}`,
    type: "invoice.payment_failed",
    data: {
      object: {
        id: "in_1",
        amount_due: 9900,
        amount_remaining: 9900,
        currency: "aud",
        next_payment_attempt: null,
        parent: { subscription_details: { subscription: "sub_1", metadata } },
        ...over,
      },
    },
  };
}

function subscriptionEvent(
  type: "updated" | "deleted",
  over: Record<string, any> = {},
) {
  return {
    id: `evt_${++eventNumber}`,
    type: `customer.subscription.${type}`,
    data: {
      object: {
        id: "sub_1",
        customer: "cus_1",
        status: type === "updated" ? "past_due" : "canceled",
        metadata: { userId: "u1" },
        // RA-8713: a base plan, so an account with no id on file may be
        // matched to it (an add-on never is).
        items: { data: [{ price: { id: PRICING_CONFIG.prices.monthly } }] },
        ...over,
      },
    },
  };
}

/**
 * `stripeStatus` is what Stripe holds when the event is handled. By default it
 * agrees with the event: a failed invoice leaves the subscription past_due.
 */
async function deliver(event: unknown, stripeStatus?: string) {
  vi.mocked(stripe.webhooks.constructEvent).mockReturnValue(event as never);
  const { type, data } = event as { type: string; data: { object: any } };
  mocks.stripeNow =
    type === "invoice.payment_failed"
      ? {
          id: "sub_1",
          status: stripeStatus ?? "past_due",
          metadata: data.object.parent?.subscription_details?.metadata ?? {},
        }
      : { ...data.object, ...(stripeStatus ? { status: stripeStatus } : {}) };
  try {
    const res = await POST(
      new NextRequest("http://localhost/api/webhooks/stripe", {
        method: "POST",
        body: "{}",
        headers: { "stripe-signature": "sig" },
      }),
    );
    return { status: res.status, body: await res.json() };
  } finally {
    mocks.stripeNow = null;
  }
}

const OK = { status: 200, body: { received: true } };
const mail = (i = 0) => mocks.send.mock.calls[i][0] as any;

describe("a failed renewal", () => {
  it.each(["paid", "void"])("is not told of once the invoice is %s", async (status) => {
    mocks.invoiceNow = { status };
    expect(await deliver(failed())).toEqual(OK);
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.notifications.size).toBe(0);
  });

  it("is told with what is owed now", async () => {
    mocks.invoiceNow = { amount_due: 9900, amount_remaining: 4500 };
    expect(await deliver(failed())).toEqual(OK);
    expect(mail().text).toContain("45.00");
    expect(mail().text).not.toContain("99.00");
  });

  it("is told by the next delivery when Stripe could not be asked about the invoice", async () => {
    const event = failed();
    mocks.invoiceNow = new Error("stripe is down");
    expect((await deliver(event)).status).toBe(500);
    expect(mocks.send).not.toHaveBeenCalled();
    mocks.invoiceNow = null;
    expect(await deliver(event)).toEqual(OK);
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it("of an add-on that says only its SKU changes no plan and tells nobody", async () => {
    expect(await deliver(failed({}, { userId: "u1", sku: "TECHNICIAN_SEATS" }), "unpaid")).toEqual(OK);
    expect(mocks.users[0].subscriptionStatus).toBe("ACTIVE");
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("emails the holder the invoice's amount and the billing page, and writes one notice", async () => {
    expect(await deliver(failed())).toEqual(OK);

    expect(mocks.users[0].subscriptionStatus).toBe("PAST_DUE");
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mail().to).toBe("owner@example.com");
    for (const body of [mail().html, mail().text]) {
      expect(body).toContain("AUD 99.00");
      expect(body).toContain("https://restoreassist.app/dashboard/subscription");
    }
    expect([...mocks.notifications.values()]).toEqual([
      expect.objectContaining({
        userId: "u1",
        title: "Payment Failed",
        message: expect.stringContaining("AUD 99.00"),
      }),
    ]);
    expect(mocks.ledger.get("payment-failed:in_1").status).toBe("SENT");
    expect(mocks.reportError).not.toHaveBeenCalled();
  });

  it("sends nothing more for a redelivered event, or for a later retry of the same invoice", async () => {
    const first = failed();
    await deliver(first);
    // A crash left the event unfinished, so the route really processes it again.
    mocks.webhookEvents.get(first.id).status = "FAILED";
    expect(await deliver(first)).toEqual(OK);
    expect(await deliver(failed())).toEqual(OK);

    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.notifications.size).toBe(1);
    expect(mocks.reportError).not.toHaveBeenCalled();
  });

  it("tells the holder again about a different invoice", async () => {
    await deliver(failed());
    await deliver(failed({ id: "in_2" }));
    expect(mocks.send).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["invoice first", () => [failed(), subscriptionEvent("updated")]],
    ["subscription first", () => [subscriptionEvent("updated"), failed()]],
  ])("gives exactly one email whichever event lands first: %s", async (_n, events) => {
    for (const event of events()) expect(await deliver(event)).toEqual(OK);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.users[0].subscriptionStatus).toBe("PAST_DUE");
  });

  it.each([
    ["aud", 9900, "AUD 99.00"],
    ["jpy", 1000, "JPY 1000"],
    ["kwd", 12340, "KWD 12.340"],
    ["isk", 100000, "ISK 1000.00"],
  ])("says the amount in the currency's own units: %s", async (currency, amount_remaining, words) => {
    await deliver(failed({ currency, amount_remaining }));
    for (const body of [mail().html, mail().text]) {
      expect(body).toMatch(new RegExp(`${words.replace(".", "\\.")}(?![\\d.]*\\d)`));
    }
    expect([...mocks.notifications.values()][0].message).toContain(words);
  });

  it("promises a retry only when Stripe has scheduled one, in Australian time", async () => {
    await deliver(failed());
    expect(mail().text).not.toMatch(/try the payment again/i);

    await deliver(
      failed({
        id: "in_2",
        next_payment_attempt: Date.parse("2026-12-03T13:30:00Z") / 1000,
      }),
    );
    for (const body of [mail(1).html, mail(1).text]) {
      expect(body).toContain("try the payment again on 4 December 2026");
    }
  });

  it("tells the holder, not another account, and needs no name on the subscription", async () => {
    // Another account first in the table. Two accounts cannot hold one id:
    // User.subscriptionId is @unique.
    mocks.users.unshift(
      holder({ id: "u2", email: "other@example.com", subscriptionId: "sub_2" }),
    );
    await deliver(failed({}, null));
    expect(mocks.send.mock.calls.map(([m]) => m.to)).toEqual(["owner@example.com"]);
    expect(mocks.reportError).not.toHaveBeenCalled();
  });

  it("sends nothing when no account holds the subscription", async () => {
    mocks.users[0].subscriptionId = "sub_2";
    expect(await deliver(failed())).toEqual(OK);
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.reportError).not.toHaveBeenCalled();
  });

  it("sends nothing to an account the subscription does not name, and reports it", async () => {
    await deliver(failed({}, { userId: "someone-else" }));
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.notifications.size).toBe(0);
    expect(mocks.reportError).toHaveBeenCalledTimes(1);
  });

  it("sends nothing to a lifetime account", async () => {
    mocks.users[0].lifetimeAccess = true;
    expect(await deliver(failed())).toEqual(OK);
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.notifications.size).toBe(0);
  });

  it("sends no base-plan words for an add-on invoice, matched or not", async () => {
    const addon = { userId: "u1", type: "voice_addon", workspaceId: "w1" };
    await deliver(
      failed({
        parent: {
          subscription_details: { subscription: "sub_addon", metadata: addon },
        },
      }),
    );
    await deliver(failed({ id: "in_2" }, addon));
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.notifications.size).toBe(0);
  });
});

describe("an ended subscription", () => {
  it("sends one email whose date is the stored end date, as an Australian day", async () => {
    expect(await deliver(subscriptionEvent("deleted"))).toEqual(OK);

    expect(mocks.users[0].subscriptionStatus).toBe("CANCELED");
    expect(mocks.users[0].subscriptionEndsAt).toEqual(NOW);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    for (const body of [mail().html, mail().text]) {
      expect(body).toContain("ended on");
      expect(body).toContain("1 December 2026");
      expect(body).not.toMatch(/continue to have access|access continues/i);
    }
    const [notice] = [...mocks.notifications.values()];
    expect(notice.message).toContain("1 December 2026");
    expect(notice.message).not.toMatch(/access continues/i);
    expect(mocks.notifications.size).toBe(1);
    expect(mocks.reportError).not.toHaveBeenCalled();
  });

  it("sends nothing more on redelivery or a second deleted event", async () => {
    const first = subscriptionEvent("deleted");
    await deliver(first);
    mocks.webhookEvents.get(first.id).status = "FAILED";
    expect(await deliver(first)).toEqual(OK);
    expect(await deliver(subscriptionEvent("deleted"))).toEqual(OK);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.notifications.size).toBe(1);
  });

  it("sends nothing and changes nothing for an event whose history row exists", async () => {
    const event = subscriptionEvent("deleted");
    mocks.subscriptionEvents.set(event.id, { id: "se_0" });
    expect(await deliver(event)).toEqual(OK);
    expect(mocks.users[0].subscriptionStatus).toBe("ACTIVE");
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.notifications.size).toBe(0);
    expect(mocks.reportError).not.toHaveBeenCalled();
  });

  it("sends nothing to a lifetime account", async () => {
    mocks.users[0].lifetimeAccess = true;
    await deliver(subscriptionEvent("deleted"));
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.notifications.size).toBe(0);
  });

  it("sends nothing for an add-on subscription", async () => {
    await deliver(
      subscriptionEvent("deleted", {
        id: "sub_addon",
        metadata: { type: "voice_addon", workspaceId: "w1", userId: "u1" },
      }),
    );
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.users[0].subscriptionStatus).toBe("ACTIVE");
  });

  it("tells the holder, not another account, and needs no name on the subscription", async () => {
    mocks.users.unshift(
      holder({ id: "u2", email: "other@example.com", subscriptionId: "sub_2" }),
    );
    expect(await deliver(subscriptionEvent("deleted", { metadata: {} }))).toEqual(OK);
    expect(mocks.send.mock.calls.map(([m]) => m.to)).toEqual(["owner@example.com"]);
    expect(mocks.users.map((u) => u.subscriptionStatus)).toEqual(["ACTIVE", "CANCELED"]);
    expect(mocks.reportError).not.toHaveBeenCalled();
  });

  it.each([
    ["a replaced subscription reached by email address", { id: "sub_old" }],
    ["a subscription that names another owner", { metadata: { userId: "u9" } }],
  ])("sends nothing and reports it for %s", async (_n, over) => {
    expect(await deliver(subscriptionEvent("deleted", over))).toEqual(OK);
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.notifications.size).toBe(0);
    expect(mocks.reportError).toHaveBeenCalledTimes(1);
  });

  // RA-8711 (RA-8705 meets RA-8707): the notice follows the downgrade. When
  // the holder rule refuses the downgrade, the account keeps its plan, so
  // "your subscription has ended" must not be sent. An id cleared during the
  // write passes the notice's own plan check, so only the refusal stops it.
  it.each([["replaced", "sub_new"], ["cleared", null]])(
    "sends nothing and reports it when the downgrade is refused because the plan was %s during the write",
    async (_how, newId) => {
    mocks.users[0].subscriptionEndsAt = NOW;
    mocks.beforeUserUpdate = () => {
      mocks.users[0].subscriptionId = newId;
    };
    try {
      expect(await deliver(subscriptionEvent("deleted"))).toEqual(OK);
    } finally {
      mocks.beforeUserUpdate = null;
    }
    expect(mocks.users[0].subscriptionStatus).toBe("ACTIVE");
    expect(mocks.users[0].subscriptionId).toBe(newId);
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.notifications.size).toBe(0);
    expect(mocks.reportError).toHaveBeenCalledTimes(1);
    },
  );
});

/**
 * Every way an account and a subscription can relate, for both notices. Told
 * only on proof: the stored id, or the subscription naming an account that has
 * no id on file. The whole table is written out, so no combination is left to
 * the imagination. "silent" is the failed renewal's lookup finding nobody.
 */
describe("who is told: every stored id against every named owner", () => {
  const STORED = { own: "sub_1", other: "sub_2", none: null } as const;
  const NAMED = {
    them: { userId: "u1" },
    another: { userId: "u9" },
    "an empty name": { userId: "" },
    "no name": {},
    "no metadata": null,
  } as const;
  const ENDED: Record<string, Record<string, string>> = {
    own: { them: "told", another: "reported", "an empty name": "told", "no name": "told", "no metadata": "told" },
    other: { them: "reported", another: "reported", "an empty name": "reported", "no name": "reported", "no metadata": "reported" },
    none: { them: "told", another: "reported", "an empty name": "reported", "no name": "reported", "no metadata": "reported" },
  };
  const cases = (["failed", "ended"] as const).flatMap((event) =>
    Object.keys(STORED).flatMap((stored) =>
      Object.keys(NAMED).map((named) => ({
        event,
        stored,
        named,
        want:
          event === "failed" && stored !== "own" ? "silent" : ENDED[stored][named],
      })),
    ),
  );

  it("covers all 30 combinations", () => expect(cases).toHaveLength(30));

  it.each(cases)(
    "$event, stored id: $stored, subscription names: $named -> $want",
    async ({ event, stored, named, want }) => {
      mocks.users[0].subscriptionId = STORED[stored as keyof typeof STORED];
      const metadata = NAMED[named as keyof typeof NAMED];
      expect(
        await deliver(
          event === "failed"
            ? failed({}, metadata)
            : subscriptionEvent("deleted", { metadata }),
        ),
      ).toEqual(OK);
      expect(mocks.send).toHaveBeenCalledTimes(want === "told" ? 1 : 0);
      expect(mocks.notifications.size).toBe(want === "told" ? 1 : 0);
      expect(mocks.reportError).toHaveBeenCalledTimes(want === "reported" ? 1 : 0);

      // RA-8707 / RA-8708: who is cancelled by a deleted subscription. One
      // holder rule decides both the cancel and the email, so an account is
      // cancelled exactly when it is told (this account has no Stripe
      // customer on file, so with no id only a subscription naming it counts).
      if (event === "ended") {
        const cancelled = want === "told";
        expect(mocks.users[0].subscriptionStatus).toBe(
          cancelled ? "CANCELED" : "ACTIVE",
        );
        expect(mocks.subscriptionEvents.size).toBe(cancelled ? 1 : 0);
      }
    },
  );
});

describe.each([
  ["failed renewal", () => failed(), "payment-failed:in_1", "PAST_DUE"],
  [
    "ended subscription",
    () => subscriptionEvent("deleted"),
    "subscription-ended:sub_1",
    "CANCELED",
  ],
])("a send that does not go out: %s", (_name, event, key, status) => {
  it.each([
    [
      "refused by the provider",
      () =>
        mocks.send.mockResolvedValue({
          data: null,
          error: { name: "mailtrap_422", message: "refused" },
        }),
      "FAILED",
    ],
    [
      "thrown",
      () => mocks.send.mockRejectedValue(new Error("socket closed")),
      "AMBIGUOUS",
    ],
    [
      "accepted with no receipt",
      () =>
        mocks.send.mockResolvedValue({
          data: null,
          error: { name: "mailtrap_missing_receipt" },
        }),
      "AMBIGUOUS",
    ],
    [
      "not configured",
      () => {
        delete process.env.MAILTRAP_API_KEY;
      },
      "FAILED",
    ],
  ])("%s: status kept, answer unchanged, recorded and reported", async (_c, arrange, ledgerStatus) => {
    arrange();
    expect(await deliver(event())).toEqual(OK);
    expect(mocks.users[0].subscriptionStatus).toBe(status);
    expect(mocks.ledger.get(key).status).toBe(ledgerStatus);
    expect(mocks.reportError).toHaveBeenCalled();
    // The in-app notice does not depend on the email provider.
    expect(mocks.notifications.size).toBe(1);
  });

  it("a proven refusal is sent by the next delivery; an unclear one never is", async () => {
    mocks.send.mockResolvedValueOnce({
      data: null,
      error: { name: "mailtrap_422", message: "refused" },
    });
    await deliver(event());
    await deliver(event());
    expect(mocks.ledger.get(key).status).toBe("SENT");
    expect(mocks.send).toHaveBeenCalledTimes(2);
    expect(mocks.notifications.size).toBe(1);

    mocks.ledger.clear();
    mocks.send.mockClear();
    mocks.send.mockRejectedValueOnce(new Error("socket closed"));
    await deliver(event());
    await deliver(event());
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it("a proven refusal goes to the corrected address; a sent or unclear one is never repeated", async () => {
    mocks.send.mockResolvedValueOnce({
      data: null,
      error: { name: "mailtrap_422", message: "refused" },
    });
    await deliver(event());
    expect(mail().to).toBe("owner@example.com");

    mocks.users[0].email = "Corrected@example.com";
    mocks.reportError.mockClear();
    await deliver(event());
    expect(mocks.send).toHaveBeenCalledTimes(2);
    expect(mail(1).to.toLowerCase()).toBe("corrected@example.com");
    expect(mocks.ledger.get(key)).toMatchObject({
      status: "SENT",
      recipient: "corrected@example.com",
    });
    expect(mocks.reportError).not.toHaveBeenCalled();

    // Sent: another change of address sends nothing and is not an error.
    mocks.users[0].email = "third@example.com";
    await deliver(event());
    expect(mocks.send).toHaveBeenCalledTimes(2);
    expect(mocks.reportError).not.toHaveBeenCalled();

    // Unclear: it may have arrived, so a change of address does not resend it.
    mocks.ledger.clear();
    mocks.send.mockClear();
    mocks.send.mockRejectedValueOnce(new Error("socket closed"));
    await deliver(event());
    mocks.users[0].email = "fourth@example.com";
    await deliver(event());
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.ledger.get(key).status).toBe("AMBIGUOUS");
  });

  it("waits for the send before it answers", async () => {
    let settle: (v: unknown) => void = () => {};
    const started = new Promise<void>((resolveStarted) => {
      mocks.send.mockImplementation(() => {
        resolveStarted();
        return new Promise((resolve) => (settle = resolve));
      });
    });
    let answered = false;
    const response = deliver(event()).then((r) => {
      answered = true;
      return r;
    });
    await Promise.race([
      started,
      response.then(() => {
        throw new Error("answered without starting the send");
      }),
    ]);
    await new Promise((r) => setTimeout(r, 20));
    expect(answered).toBe(false);
    settle({ data: { id: "msg_1" }, error: null });
    expect(await response).toEqual(OK);
  });

  it("carries no emoji in the subject, body or log lines", async () => {
    await deliver(event());
    const logged = (["log", "warn", "error"] as const).flatMap((level) =>
      vi.mocked(console[level]).mock.calls.flat().map(String),
    );
    // The copyright sign is text, not an emoji.
    const emoji = /(?!©)\p{Extended_Pictographic}|\p{Regional_Indicator}/u;
    expect(String.fromCodePoint(0x1f4b3)).toMatch(emoji);
    for (const text of [mail().subject, mail().html, mail().text, ...logged]) {
      expect(text).not.toMatch(emoji);
    }
  });
});

/**
 * The founder's ruling of 05/12/2026, "Build retry first": a "plan ended" email
 * that did not go out is sent again by the scheduled retry job, with nothing
 * from Stripe to prompt it.
 */
describe("a plan-ended email that did not go out is sent by the retry job", () => {
  const KEY = "subscription-ended:sub_1";
  const MINUTE = 60_000;
  const refused = () => ({
    data: null,
    error: { name: "mailtrap_422", message: "refused" },
  });
  const later = (minutes: number) =>
    vi.setSystemTime(new Date(NOW.getTime() + minutes * MINUTE));
  const runJob = async () => {
    const res = await retryJob(
      new NextRequest("http://localhost/api/cron/retry-failed-webhooks"),
    );
    return res.json();
  };
  const row = () => mocks.ledger.get(KEY);
  const end = async () => {
    expect(await deliver(subscriptionEvent("deleted"))).toEqual(OK);
  };
  const endRefused = async () => {
    mocks.send.mockResolvedValueOnce(refused());
    await end();
    expect(row().status).toBe("FAILED");
    mocks.reportError.mockClear();
  };

  it("sends a refused email again, once, to the holder", async () => {
    await endRefused();
    later(61);
    expect((await runJob()).status).toBe("completed");

    expect(mocks.send).toHaveBeenCalledTimes(2);
    expect(mail(1).to).toBe("owner@example.com");
    expect(mail(1).subject).toBe(mail(0).subject);
    expect(row().status).toBe("SENT");
    expect(mocks.notifications.size).toBe(1);
    expect(mocks.reportError).not.toHaveBeenCalled();

    later(600);
    await runJob();
    expect(mocks.send).toHaveBeenCalledTimes(2);
  });

  it("sends an email that was never started because the read after the downgrade failed", async () => {
    mocks.beforeUserUpdate = () => {
      mocks.failNextRead = true;
    };
    try {
      await end();
    } finally {
      mocks.beforeUserUpdate = null;
    }
    expect(mocks.users[0].subscriptionStatus).toBe("CANCELED");
    expect(mocks.send).not.toHaveBeenCalled();
    expect(row()).toMatchObject({ status: "FAILED", attemptCount: 0 });

    later(14);
    await runJob();
    expect(mocks.send).not.toHaveBeenCalled();

    later(20);
    await runJob();
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(row().status).toBe("SENT");
    expect(mocks.notifications.size).toBe(1);
  });

  it("leaves a fresh row alone, so it never races the webhook's own send", async () => {
    await endRefused();
    later(14);
    await runJob();
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.retrieveSubscription).not.toHaveBeenCalled();
  });

  it("waits longer after each refusal", async () => {
    await endRefused();
    mocks.send.mockResolvedValue(refused());
    later(61);
    await runJob();
    expect(row()).toMatchObject({ status: "FAILED", attemptCount: 2 });
    later(61 + 119);
    await runJob();
    expect(mocks.send).toHaveBeenCalledTimes(2);
    later(61 + 121);
    await runJob();
    expect(mocks.send).toHaveBeenCalledTimes(3);
    expect(row()).toMatchObject({ status: "FAILED", resolvedAt: null });
  });

  it("never resends an email that may have gone out", async () => {
    mocks.send.mockRejectedValueOnce(new Error("socket closed"));
    await end();
    expect(row().status).toBe("AMBIGUOUS");
    later(600);
    await runJob();
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.retrieveSubscription).not.toHaveBeenCalled();
  });

  it("goes to the holder's corrected address", async () => {
    await endRefused();
    mocks.users[0].email = "corrected@example.com";
    later(61);
    await runJob();
    expect(mail(1).to).toBe("corrected@example.com");
    expect(row().status).toBe("SENT");
  });

  it("reaches a holder with no subscription id on file, named by the subscription (RA-6939)", async () => {
    mocks.users[0].subscriptionId = null;
    await endRefused();
    later(61);
    await runJob();
    expect(mocks.send).toHaveBeenCalledTimes(2);
    expect(row().status).toBe("SENT");
  });

  describe("a legacy holder (no id on file, matched by customer) once Stripe has deleted the subscription (RA-8708)", () => {
    const gone = () =>
      mocks.retrieveSubscription.mockRejectedValue(
        Object.assign(new Error("No such subscription"), {
          code: "resource_missing",
        }),
      );
    const endLegacyRefused = async () => {
      Object.assign(mocks.users[0], {
        subscriptionId: null,
        stripeCustomerId: "cus_1",
      });
      mocks.send.mockResolvedValueOnce(refused());
      expect(
        await deliver(subscriptionEvent("deleted", { metadata: {} })),
      ).toEqual(OK);
      expect(mocks.users[0].subscriptionStatus).toBe("CANCELED");
      expect(row().status).toBe("FAILED");
      mocks.reportError.mockClear();
      gone();
    };

    it("is still sent the email, from the account its own record was written for", async () => {
      await endLegacyRefused();
      later(61);
      await runJob();
      expect(mocks.send).toHaveBeenCalledTimes(2);
      expect(mail(1).to).toBe("owner@example.com");
      expect(row().status).toBe("SENT");
      expect(mocks.reportError).not.toHaveBeenCalled();
    });

    it("is not sent when the record was not written for that account", async () => {
      await endLegacyRefused();
      row().payloadHash = "0".repeat(64);
      later(61);
      await runJob();
      expect(mocks.send).toHaveBeenCalledTimes(1);
      expect(row().resolutionEvidence).toMatch(/^not re-sent: /);
    });

    it("is not reached through its record while Stripe still has the subscription and it is someone else's", async () => {
      await endLegacyRefused();
      mocks.retrieveSubscription.mockReset();
      mocks.retrieveSubscription.mockResolvedValue({
        id: "sub_1",
        customer: "cus_9",
        metadata: {},
        items: { data: [{ price: { id: PRICING_CONFIG.prices.monthly } }] },
      });
      later(61);
      await runJob();
      expect(mocks.send).toHaveBeenCalledTimes(1);
      expect(row().resolutionEvidence).toMatch(/^not re-sent: /);
    });

    it("is not sent to an account that now holds another subscription", async () => {
      await endLegacyRefused();
      mocks.users[0].subscriptionId = "sub_other";
      later(61);
      await runJob();
      expect(mocks.send).toHaveBeenCalledTimes(1);
      expect(row().resolutionEvidence).toMatch(/^not re-sent: /);
    });
  });

  it.each([
    ["has bought a new plan", { subscriptionId: "sub_new", subscriptionStatus: "ACTIVE" }],
    ["is active again", { subscriptionStatus: "ACTIVE" }],
    ["now has lifetime access", { lifetimeAccess: true }],
    ["has no stored end date", { subscriptionEndsAt: null }],
  ])("does not tell an account that %s, and closes the row", async (_why, change) => {
    await endRefused();
    Object.assign(mocks.users[0], change);
    later(61);
    await runJob();
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(row().resolvedAt).toBeInstanceOf(Date);
    expect(row().resolutionEvidence).toMatch(/^not re-sent: /);
    expect(mocks.reportError).toHaveBeenCalledTimes(1);

    later(600);
    await runJob();
    expect(mocks.reportError).toHaveBeenCalledTimes(1);
  });

  it("never sends one account's email to another", async () => {
    mocks.users[0].subscriptionId = null;
    await endRefused();
    mocks.users[0].subscriptionStatus = "CANCELED";
    mocks.users.push(
      holder({
        id: "u2",
        email: "other@example.com",
        subscriptionStatus: "CANCELED",
        subscriptionId: null,
      }),
    );
    mocks.retrieveSubscription.mockResolvedValue({
      id: "sub_1",
      metadata: { userId: "u2" },
    });
    later(61);
    await runJob();
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.reportError).toHaveBeenCalled();
  });

  it("gives up after three days, closes the row and says so", async () => {
    await endRefused();
    later(3 * 24 * 60 + 1);
    await runJob();
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(row().resolutionEvidence).toMatch(/three days/);
    expect(mocks.reportError).toHaveBeenCalledTimes(1);
  });

  it("keeps the row open when Stripe cannot be read, and still sends the others", async () => {
    await endRefused();
    mocks.users.push(
      holder({ id: "u2", email: "second@example.com", subscriptionId: "sub_2" }),
    );
    mocks.send.mockResolvedValueOnce(refused());
    await deliver(
      subscriptionEvent("deleted", { id: "sub_2", metadata: { userId: "u2" } }),
    );
    mocks.reportError.mockClear();
    mocks.retrieveSubscription.mockImplementation(async (id: string) => {
      if (id === "sub_1") throw new Error("stripe unavailable");
      return { id, metadata: { userId: "u2" } };
    });
    later(61);
    expect((await runJob()).status).toBe("completed");
    expect(row()).toMatchObject({ status: "FAILED", resolvedAt: null });
    expect(mocks.ledger.get("subscription-ended:sub_2").status).toBe("SENT");
    expect(mocks.reportError).toHaveBeenCalledTimes(1);
  });

  /** More owed rows like sub_1's, whose keys sort before it. */
  const crowd = (count: number, over: Record<string, unknown>) => {
    for (let i = 0; i < count; i++) {
      const key = `subscription-ended:sub_0crowd_${String(i).padStart(3, "0")}`;
      mocks.ledger.set(key, { ...row(), id: key, idempotencyKey: key, ...over });
    }
  };
  const minutesAgo = (minutes: number) =>
    new Date(NOW.getTime() - minutes * MINUTE);

  it("still sends an owed email behind more than a page of rows whose lookup always fails", async () => {
    await endRefused();
    crowd(201, { createdAt: minutesAgo(60), updatedAt: minutesAgo(60) });
    mocks.retrieveSubscription.mockImplementation(async (id: string) => {
      if (id.startsWith("sub_0crowd")) throw new Error("no such subscription");
      return { id, metadata: { userId: "u1" } };
    });
    later(61);
    await runJob();
    expect(row().status).toBe("SENT");
  });

  it("still sends a due email behind a page of rows that are not due yet", async () => {
    await endRefused();
    crowd(200, {
      attemptCount: 10,
      createdAt: minutesAgo(60),
      updatedAt: minutesAgo(1),
    });
    mocks.retrieveSubscription.mockClear();
    later(61);
    await runJob();
    expect(row().status).toBe("SENT");
    expect(mocks.retrieveSubscription).toHaveBeenCalledTimes(1);
  });

  it("records a turn before the lookup, and tries a failed turn at the next run behind rows still waiting", async () => {
    await endRefused();
    mocks.users.push(
      holder({ id: "u2", email: "second@example.com", subscriptionId: "sub_2" }),
    );
    later(10);
    mocks.send.mockResolvedValueOnce(refused());
    await deliver(
      subscriptionEvent("deleted", { id: "sub_2", metadata: { userId: "u2" } }),
    );
    const turns: [string, Date][] = [];
    mocks.retrieveSubscription.mockImplementation(async (id: string) => {
      turns.push([id, mocks.ledger.get(`subscription-ended:${id}`).updatedAt]);
      if (id === "sub_1") throw new Error("stripe unavailable");
      return { id, metadata: { userId: "u2" } };
    });

    later(61);
    await runJob();
    expect(turns).toEqual([["sub_1", new Date(NOW.getTime() + 61 * MINUTE)]]);
    expect(row()).toMatchObject({ status: "FAILED", attemptCount: 1 });

    turns.length = 0;
    later(91);
    await runJob();
    expect(turns.map(([id]) => id)).toEqual(["sub_2", "sub_1"]);
    expect(mocks.ledger.get("subscription-ended:sub_2").status).toBe("SENT");

    later(3 * 24 * 60 + 1);
    await runJob();
    expect(row().resolutionEvidence).toMatch(/three days/);
  });

  it("leaves a failed-renewal row to Stripe's own next attempt", async () => {
    mocks.send.mockResolvedValueOnce(refused());
    await deliver(failed());
    later(600);
    await runJob();
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.retrieveSubscription).not.toHaveBeenCalled();
    expect([...mocks.ledger.values()]).toEqual([
      expect.not.objectContaining({ resolvedAt: expect.any(Date) }),
    ]);
  });

  it("writes no waiting row when the downgrade is refused", async () => {
    mocks.beforeUserUpdate = () => {
      mocks.users[0].subscriptionId = "sub_new";
    };
    try {
      await end();
    } finally {
      mocks.beforeUserUpdate = null;
    }
    expect(mocks.ledger.size).toBe(0);
  });

  it("still sends when the webhook retries in the same job fail, and the job says it failed", async () => {
    await endRefused();
    mocks.webhookRetries.mockRejectedValue(new Error("webhook queue unreadable"));
    later(61);
    expect((await runJob()).status).toBe("failed");
    expect(row().status).toBe("SENT");
  });
});

describe("the iOS shell guard on the Stripe webhook", () => {
  it("refuses a request marked as the iOS app before reading it", async () => {
    vi.mocked(stripe.webhooks.constructEvent).mockClear();
    const res = await POST(
      new NextRequest("http://localhost/api/webhooks/stripe", {
        method: "POST",
        body: "{}",
        headers: { "stripe-signature": "sig", "x-capacitor-platform": "ios" },
      }),
    );
    expect(res.status).toBe(403);
    expect(stripe.webhooks.constructEvent).not.toHaveBeenCalled();
  });
});

// RA-8431, owner ruling 05/12/2026: unpaid expires the account. Stripe sends the
// last failed invoice and the subscription update to unpaid side by side, in
// either order; the account must end EXPIRED both ways.
describe("a renewal that ends unpaid (RA-8431)", () => {
  it("update to unpaid, then the failed invoice: stays EXPIRED", async () => {
    expect(await deliver(subscriptionEvent("updated", { status: "unpaid" }))).toEqual(OK);
    expect(mocks.users[0].subscriptionStatus).toBe("EXPIRED");
    expect(await deliver(failed(), "unpaid")).toEqual(OK);
    expect(mocks.users[0].subscriptionStatus).toBe("EXPIRED");
  });

  it("the failed invoice, then the update to unpaid: ends EXPIRED", async () => {
    expect(await deliver(failed())).toEqual(OK);
    expect(mocks.users[0].subscriptionStatus).toBe("PAST_DUE");
    expect(await deliver(subscriptionEvent("updated", { status: "unpaid" }))).toEqual(OK);
    expect(mocks.users[0].subscriptionStatus).toBe("EXPIRED");
  });

  it("a later update to active restores it", async () => {
    await deliver(subscriptionEvent("updated", { status: "unpaid" }));
    await deliver(failed(), "unpaid");
    expect(await deliver(subscriptionEvent("updated", { status: "active" }))).toEqual(OK);
    expect(mocks.users[0].subscriptionStatus).toBe("ACTIVE");
  });
});
