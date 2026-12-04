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
    Object.entries(where).every(([k, v]) =>
      k === "AND"
        ? (v as any[]).every((w) => matches(row, w))
        : row[k] === v,
    );
  const pick = (where: any) => mocks.users.filter((u) => matches(u, where));
  const table = (rows: Map<string, any>, key: string) => ({
    create: async ({ data }: any) => {
      const id = data[key] ?? `auto-${rows.size}`;
      if (rows.has(id)) throw unique();
      const row = { id, createdAt: new Date(), ...data };
      rows.set(id, row);
      return row;
    },
    findUnique: async ({ where }: any) => rows.get(where[key]) ?? null,
    updateMany: async ({ where, data }: any) => {
      const row = rows.get(where[key]);
      if (!row || !matches(row, where)) return { count: 0 };
      Object.assign(row, data);
      return { count: 1 };
    },
  });
  const client: any = {
      user: {
        findFirst: async ({ where }: any) => pick(where)[0] ?? null,
        findUnique: async ({ where }: any) => pick(where)[0] ?? null,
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
  // A throw puts the history rows back, as a real transaction would. While one
  // is open, the history and user tables answer only through its own client:
  // work done through the outer client would not be rolled back.
  let open = false;
  client.$transaction = async (work: (tx: unknown) => Promise<unknown>) => {
    const before = [...mocks.subscriptionEvents];
    open = true;
    try {
      return await work({ user: client.user, subscriptionEvent: client.subscriptionEvent });
    } catch (err) {
      mocks.subscriptionEvents.clear();
      for (const [key, row] of before) mocks.subscriptionEvents.set(key, row);
      throw err;
    } finally {
      open = false;
    }
  };
  return {
    prisma: new Proxy(client, {
      get(target, table) {
        if (open && (table === "user" || table === "subscriptionEvent")) {
          throw new Error(`${table} used outside the open transaction`);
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
      events: eventsAsDelivered(constructEvent),
    },
  };
});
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
import { stripe } from "@/lib/stripe";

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
        items: { data: [] },
        ...over,
      },
    },
  };
}

async function deliver(event: unknown) {
  vi.mocked(stripe.webhooks.constructEvent).mockReturnValue(event as never);
  const res = await POST(
    new NextRequest("http://localhost/api/webhooks/stripe", {
      method: "POST",
      body: "{}",
      headers: { "stripe-signature": "sig" },
    }),
  );
  return { status: res.status, body: await res.json() };
}

const OK = { status: 200, body: { received: true } };
const mail = (i = 0) => mocks.send.mock.calls[i][0] as any;

describe("a failed renewal", () => {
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
  ])("says the amount in the currency's own units: %s", async (currency, amount_due, words) => {
    await deliver(failed({ currency, amount_due }));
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

      // RA-8707: who is cancelled by a deleted subscription. The stored id
      // decides; by email alone, only an account with no id on file that the
      // subscription does not deny (RA-6939).
      if (event === "ended") {
        const cancelled =
          stored === "own" || (stored === "none" && named !== "another");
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
