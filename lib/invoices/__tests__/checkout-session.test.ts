/**
 * One invoice never has two payable Stripe sessions.
 *
 * Both checkout routes run for real against one in-memory Stripe and one
 * in-memory audit log, so a session opened by staff and one opened by the
 * homeowner are seen together. Nothing here reaches Stripe.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { LOOK_BACK_MS } from "../left-open-checkouts";

type Row = { id: string; action: string; createdAt: Date; metadata: Record<string, unknown> };
type Session = Record<string, unknown> & { id: string; status: string; account: string };

const world = vi.hoisted(() => ({
  sessions: new Map<string, Record<string, unknown>>(),
  rows: [] as Array<Record<string, unknown>>,
  payments: new Set<string>(),
  invoice: {} as Record<string, unknown>,
  /** Runs once, when the earlier session's payment is looked up. */
  onPaymentLookup: null as null | (() => void),
  account: "acct_firm",
  seq: 0,
  clock: 0,
  failAudit: false,
  /** Runs once, between writing the audit row and reading the rivals. */
  afterAudit: null as null | (() => Promise<unknown>),
  /** Runs once, just before a session is created. */
  beforeCreate: null as null | (() => Promise<unknown>),
}));

vi.mock("@/lib/stripe", () => {
  const get = (id: string, options?: { stripeAccount?: string }) => {
    const s = world.sessions.get(id);
    if (!s || s.account !== options?.stripeAccount) throw new Error(`No such session: ${id}`);
    return s;
  };
  return {
    stripe: {
      checkout: {
        sessions: {
          create: async (params: Record<string, any>, options: { stripeAccount: string }) => {
            const hook = world.beforeCreate;
            world.beforeCreate = null;
            await hook?.();
            const id = `cs_${++world.seq}`;
            const price = params.line_items[0].price_data;
            const s = {
              id,
              status: "open",
              account: options.stripeAccount,
              url: `https://checkout.stripe.test/${id}`,
              amount_total: price.unit_amount,
              currency: price.currency,
              success_url: params.success_url,
              customer_email: params.customer_email,
              metadata: params.metadata,
              expires_at: params.expires_at ?? Math.floor(Date.now() / 1000) + 86_400,
              payment_intent: null,
            };
            world.sessions.set(id, s);
            return { ...s };
          },
          retrieve: async (id: string, _p: unknown, options: { stripeAccount?: string }) => ({
            ...get(id, options),
          }),
          expire: async (id: string, _p: unknown, options: { stripeAccount?: string }) => {
            const s = get(id, options);
            if (s.status !== "open") throw new Error("Only open sessions can be expired");
            s.status = "expired";
            return { ...s };
          },
        },
      },
    },
  };
});
vi.mock("@/lib/auth/redact-money");
vi.mock("next-auth", () => ({ getServerSession: vi.fn(async () => ({ user: { id: "u_owner" } })) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/auth/own-records", () =>
  import("@/lib/auth/__tests__/helpers/own-records-current-member"),
);
vi.mock("@/lib/idempotency", () => ({
  withIdempotency: (_req: unknown, _scope: string, fn: () => unknown) => fn(),
}));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: vi.fn(async () => null) }));
vi.mock("@/lib/invoices/online-payment-availability", () => ({
  ONLINE_PAYMENT_REASON_MESSAGES: {},
  getInvoiceOnlinePayment: vi.fn(async () => ({
    available: true,
    workspaceId: "ws_A",
    stripeAccountId: world.account,
  })),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    invoice: { findFirst: async () => world.invoice, findUnique: async () => world.invoice },
    invoiceAuditLog: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        if (world.failAudit) throw new Error("database unavailable");
        const row = { id: `al_${world.rows.length + 1}`, createdAt: new Date(Date.now() + ++world.clock), ...data };
        world.rows.push(row);
        const hook = world.afterAudit;
        world.afterAudit = null;
        await hook?.();
        return row;
      },
      findMany: async ({ where }: { where: { action: string } }) =>
        world.rows
          .filter((r) => r.action === where.action)
          .sort((a, b) => (b as Row).createdAt.getTime() - (a as Row).createdAt.getTime())
          .map((r) => ({ ...r })),
    },
    invoicePayment: {
      findUnique: async ({ where }: { where: { stripePaymentIntentId: string } }) => {
        const hook = world.onPaymentLookup;
        world.onPaymentLookup = null;
        hook?.();
        return world.payments.has(where.stripePaymentIntentId) ? { id: "pay_1" } : null;
      },
    },
  },
}));

import { POST as staffPost } from "@/app/api/invoices/[id]/checkout/route";
import { POST as publicPost } from "@/app/api/invoices/public/[token]/checkout/route";

const TOKEN = "t".repeat(43);
const staff = () =>
  staffPost(new NextRequest("http://localhost/api/invoices/inv_1/checkout", { method: "POST" }), {
    params: Promise.resolve({ id: "inv_1" }),
  });
const homeowner = () =>
  publicPost(new NextRequest(`http://localhost/api/invoices/public/${TOKEN}/checkout`, { method: "POST" }), {
    params: Promise.resolve({ token: TOKEN }),
  });
const all = () => [...world.sessions.values()] as Session[];
const open = () => all().filter((s) => s.status === "open");
const finish = (id: string, pi: Record<string, unknown>) =>
  Object.assign(world.sessions.get(id)!, { status: "complete", payment_intent: pi });

beforeEach(() => {
  vi.stubEnv("INVOICE_ONLINE_PAYMENT_ENABLED", "true");
  vi.spyOn(console, "error").mockImplementation(() => {});
  world.sessions.clear();
  world.rows.length = 0;
  world.payments.clear();
  Object.assign(world, { seq: 0, clock: 0, failAudit: false, afterAudit: null, beforeCreate: null, onPaymentLookup: null, account: "acct_firm" });
  world.invoice = {
    id: "inv_1",
    userId: "u_owner",
    workspaceId: "ws_A",
    status: "SENT",
    totalIncGST: 11_000,
    amountPaid: 0,
    amountDue: 11_000,
    currency: "AUD",
    invoiceNumber: "INV-0001",
    customerName: "Test Customer",
    customerEmail: "customer@client.com.au",
    publicToken: TOKEN,
    publicTokenExpiresAt: new Date(Date.now() + 86_400_000),
    lineItems: [],
  };
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("one payable session per invoice", () => {
  it("gives the homeowner the same open session when they press Pay now again", async () => {
    const first = await (await homeowner()).json();
    const second = await (await homeowner()).json();
    expect(second.url).toBe(first.url);
    expect(all()).toHaveLength(1);
  });

  it("closes the staff session when the homeowner starts their own, and the other way round", async () => {
    expect((await staff()).status).toBe(200);
    expect((await homeowner()).status).toBe(200);
    expect(open().map((s) => s.id)).toEqual(["cs_2"]);
    expect((await staff()).status).toBe(200);
    expect(open().map((s) => s.id)).toEqual(["cs_3"]);
  });

  it.each([
    ["the amount owing", () => Object.assign(world.invoice, { status: "PARTIALLY_PAID", amountPaid: 1_000, amountDue: 10_000 })],
    ["the customer's email", () => Object.assign(world.invoice, { customerEmail: "new@client.com.au" })],
    ["the invoice number", () => Object.assign(world.invoice, { invoiceNumber: "INV-0002" })],
  ])("replaces the open session after a change to %s", async (_what, change) => {
    await homeowner();
    change();
    expect((await homeowner()).status).toBe(200);
    expect(open()).toHaveLength(1);
    expect(open()[0].id).toBe("cs_2");
    expect(open()[0].amount_total).toBe(world.invoice.amountDue);
  });

  it("closes a session left open on the account the business used before", async () => {
    await homeowner();
    world.account = "acct_new";
    expect((await homeowner()).status).toBe(200);
    expect(open().map((s) => [s.id, s.account])).toEqual([["cs_2", "acct_new"]]);
  });

  it("starts a new session when the old one has expired", async () => {
    await homeowner();
    world.sessions.get("cs_1")!.status = "expired";
    expect((await homeowner()).status).toBe(200);
    expect(open().map((s) => s.id)).toEqual(["cs_2"]);
  });

  it("two requests that cannot see each other leave one payable session", async () => {
    // Both pass the first look before either has created anything.
    let other: Response | undefined;
    world.beforeCreate = async () => {
      other = await homeowner();
    };
    const mine = await staff();
    expect(open()).toHaveLength(1);
    const handedOut = [];
    for (const res of [mine, other!]) if (res.status === 200) handedOut.push((await res.clone().json()).url);
    expect(handedOut).toContain(open()[0].url);
  });

  it("the losing request hands out no link, and says it may be tried again", async () => {
    world.afterAudit = async () => {
      await staff();
    };
    const res = await homeowner();
    expect(res.status).toBe(409);
    expect(res.headers.get("X-RestoreAssist-Idempotency-No-Cache")).toBe("true");
    expect(JSON.stringify(await res.json())).not.toContain("checkout.stripe");
    expect(open()).toHaveLength(1);
  });
});

describe("a payment already under way is never charged twice", () => {
  it.each([
    ["paid, not recorded yet", { id: "pi_1", status: "succeeded", latest_charge: { refunded: false } }],
    ["a bank debit still clearing", { id: "pi_1", status: "processing", latest_charge: null }],
  ])("refuses while a session is %s", async (_name, pi) => {
    await homeowner();
    finish("cs_1", pi);
    for (const res of [await homeowner(), await staff()]) {
      expect(res.status).toBe(409);
      expect((await res.json()).error.message).toMatch(/payment/i);
    }
    expect(all()).toHaveLength(1);
  });

  it("opens nothing when the payment is recorded while this request is looking", async () => {
    await homeowner();
    finish("cs_1", { id: "pi_1", status: "succeeded", latest_charge: { refunded: false } });
    world.onPaymentLookup = () => {
      world.payments.add("pi_1");
      world.invoice = { ...world.invoice, status: "PAID", amountPaid: 11_000, amountDue: 0 };
    };
    expect((await homeowner()).status).toBe(409);
    expect(all()).toHaveLength(1);
  });

  it.each([
    ["was recorded", { id: "pi_1", status: "succeeded", latest_charge: { refunded: false } }, true],
    ["failed", { id: "pi_1", status: "requires_payment_method", latest_charge: null }, false],
    ["was cancelled", { id: "pi_1", status: "canceled", latest_charge: null }, false],
    ["was refunded in full", { id: "pi_1", status: "succeeded", latest_charge: { refunded: true } }, false],
  ])("allows a new session when the earlier payment %s", async (_name, pi, recorded) => {
    await homeowner();
    finish("cs_1", pi);
    if (recorded) world.payments.add("pi_1");
    expect((await homeowner()).status).toBe(200);
    expect(open().map((s) => s.id)).toEqual(["cs_2"]);
  });
});

describe("a session is short-lived and never outlasts its balance", () => {
  it("can be paid for about half an hour, the shortest Stripe allows", async () => {
    for (const start of [homeowner, staff]) {
      world.sessions.clear();
      world.rows.length = 0;
      expect((await start()).status).toBe(200);
      const left = (open()[0].expires_at as number) - Date.now() / 1000;
      expect(left).toBeGreaterThan(30 * 60);
      expect(left).toBeLessThanOrEqual(32 * 60);
      // The scheduled check must look back further than a page can last.
      expect(left * 1000).toBeLessThan(LOOK_BACK_MS);
    }
  });

  it("is closed when the invoice changed while it was being created", async () => {
    // The change was committed before the audit row existed, so whoever made it
    // could not have found this session to close it.
    world.beforeCreate = async () => {
      world.invoice = { ...world.invoice, status: "CANCELLED" };
    };
    expect((await homeowner()).status).toBe(409);
    expect(all()).toHaveLength(1);
    expect(open()).toEqual([]);
  });
});

describe("failures leave nothing payable behind", () => {
  it("closes the new session when it cannot be written to the audit log", async () => {
    world.failAudit = true;
    expect((await homeowner()).status).toBeGreaterThanOrEqual(500);
    expect(open()).toEqual([]);
  });

  it("creates nothing when an earlier session cannot be checked", async () => {
    await homeowner();
    world.sessions.delete("cs_1");
    expect((await homeowner()).status).toBeGreaterThanOrEqual(400);
    expect(all()).toEqual([]);
  });

  it("does not let an old session that can no longer be read block payment", async () => {
    await homeowner();
    world.sessions.delete("cs_1");
    (world.rows[0] as Row).createdAt = new Date(Date.now() - 26 * 60 * 60 * 1000);
    expect((await homeowner()).status).toBe(200);
  });
});
