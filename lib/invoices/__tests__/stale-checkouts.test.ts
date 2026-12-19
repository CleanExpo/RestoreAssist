/**
 * An open Stripe session must not outlive the balance it was opened for, and a
 * payment that cannot be recorded must reach the business. Stripe is a double.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type Stripe from "stripe";

type Loose = Record<string, any>;
const w = vi.hoisted(() => ({
  invoice: null as Record<string, any> | null,
  rows: [] as Array<Record<string, any>>,
  notices: [] as Array<Record<string, any>>,
  sessions: new Map<string, Record<string, any>>(),
  stripeDown: false,
  dbDown: false,
  noticesDown: false,
  worksFor: {} as Record<string, string>,
  blind: new Set<string>(),
  recorded: new Set<string>(),
  accountOwner: {} as Record<string, string>,
  calls: [] as Array<{ call: string; options: any }>,
}));

vi.mock("@/lib/stripe", () => {
  const reach = (call: string, id: string, options: any) => {
    w.calls.push({ call, options });
    if (w.stripeDown) throw new Error("connect ETIMEDOUT");
    const s = w.sessions.get(id);
    if (!s || s.account !== options?.stripeAccount) throw new Error("No such session");
    return s;
  };
  return {
    stripe: {
      checkout: {
        sessions: {
          retrieve: async (id: string, _p: unknown, o: unknown) => ({ ...reach("retrieve", id, o) }),
          expire: async (id: string, _p: unknown, o: unknown) => {
            const s = reach("expire", id, o);
            if (s.status !== "open") throw new Error("Only open sessions can be expired");
            s.status = "expired";
            return { ...s };
          },
        },
      },
    },
  };
});
vi.mock("@/lib/lifecycle/subscribers/invoice-paid", () => ({ onInvoicePaid: vi.fn(async () => ({})) }));
vi.mock("@/lib/auth/redact-money", () => ({
  canSeeMoney: async (s: { user: { id: string } }) => !w.blind.has(s.user.id),
}));
vi.mock("@/lib/prisma", () => {
  const insert = (list: Loose[]) => async ({ data }: { data: Loose }) => {
    if (data.id && list.some((r) => r.id === data.id)) {
      throw Object.assign(new Error("duplicate"), { code: "P2002" });
    }
    const row = { id: `row_${list.length + 1}`, createdAt: new Date(), ...data };
    list.push(row);
    return row;
  };
  const prisma: Loose = {
    invoice: {
      findUnique: async () => {
        if (w.dbDown) throw new Error("database unavailable");
        return w.invoice;
      },
      updateMany: async ({ data }: any) => {
        Object.assign(w.invoice!, data);
        return { count: 1 };
      },
    },
    invoiceAuditLog: {
      create: insert(w.rows),
      findMany: async ({ where }: any) =>
        w.rows.filter(
          (r) => r.action === where.action && (!where.createdAt?.gt || r.createdAt > where.createdAt.gt),
        ),
    },
    notification: {
      create: async (args: { data: Loose }) => {
        if (w.noticesDown) throw new Error("notification table unavailable");
        return insert(w.notices)(args);
      },
    },
    user: {
      findUnique: async ({ where }: any) =>
        w.worksFor[where.id] ? { organization: { ownerId: w.worksFor[where.id] } } : null,
    },
    invoicePayment: {
      findUnique: async ({ where }: any) =>
        w.recorded.has(where.stripePaymentIntentId) ? { id: "pay" } : null,
      create: async ({ data }: any) => {
        w.recorded.add(data.stripePaymentIntentId);
        return { id: "pay" };
      },
    },
    invoicePaymentAllocation: { create: async () => ({}) },
    workspace: {
      findUnique: async ({ where }: any) => {
        const ownerId = w.accountOwner[where.stripeConnectAccountId];
        return ownerId ? { ownerId } : null;
      },
    },
    stripeWebhookEvent: { updateMany: async () => ({ count: 1 }) },
    $transaction: (work: (tx: unknown) => unknown) => work(prisma),
  };
  return { prisma };
});

import { closeStaleCheckouts } from "../checkout-session";
import { reconcileInvoicePaymentIntent } from "../reconcile-stripe-payment-intent";

const addSession = (id: string, amount: number, over: Loose = {}) => {
  w.sessions.set(id, { id, status: "open", account: "acct_firm", amount_total: amount, payment_intent: null, ...over });
  w.rows.push({
    id: `al_${id}`,
    action: "checkout_created",
    createdAt: new Date(),
    metadata: { sessionId: id, amount, connectedAccountId: over.account ?? "acct_firm" },
  });
};
const raised = () => w.rows.filter((r) => ["checkout_close_failed", "payment_not_recorded"].includes(r.action));
const told = () => w.notices.map((n) => n.userId).sort();

beforeEach(() => {
  w.rows.length = 0;
  w.notices.length = 0;
  w.calls.length = 0;
  w.sessions.clear();
  w.blind.clear();
  w.recorded.clear();
  w.stripeDown = w.dbDown = w.noticesDown = false;
  w.worksFor = { u_staff: "u_owner" };
  w.accountOwner = { acct_firm: "u_owner" };
  w.invoice = {
    id: "inv_1",
    userId: "u_staff",
    invoiceNumber: "INV-0001",
    status: "SENT",
    currency: "AUD",
    totalIncGST: 11_000,
    amountPaid: 0,
    amountDue: 11_000,
    workspaceId: "ws_A",
    workspace: { ownerId: "u_owner", stripeConnectAccountId: "acct_firm" },
  };
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("closeStaleCheckouts", () => {
  it("leaves a session that still matches what is owing", async () => {
    addSession("cs_1", 11_000);
    await closeStaleCheckouts("inv_1");
    expect(w.sessions.get("cs_1")!.status).toBe("open");
    expect(w.calls).toEqual([]);
  });

  it.each([
    ["paid", { status: "PAID", amountPaid: 11_000, amountDue: 0 }],
    ["cancelled", { status: "CANCELLED" }],
    ["written off", { status: "WRITTEN_OFF" }],
    ["refunded", { status: "REFUNDED" }],
    ["part paid", { status: "PARTIALLY_PAID", amountPaid: 4_000, amountDue: 7_000 }],
    ["repriced", { totalIncGST: 12_000, amountDue: 12_000 }],
  ])("closes the open session of an invoice that is now %s", async (_n, change) => {
    addSession("cs_1", 11_000);
    Object.assign(w.invoice!, change);
    await closeStaleCheckouts("inv_1");
    expect(w.sessions.get("cs_1")!.status).toBe("expired");
    expect(raised()).toEqual([]);
    expect(w.notices).toEqual([]);
  });

  it("says nothing about a session that already ended or whose payment is recorded", async () => {
    addSession("cs_old", 11_000, { status: "expired" });
    addSession("cs_paid", 11_000, {
      status: "complete",
      payment_intent: { id: "pi_1", status: "succeeded", latest_charge: { refunded: false } },
    });
    w.recorded.add("pi_1");
    w.invoice!.status = "PAID";
    await closeStaleCheckouts("inv_1");
    expect(w.calls.length).toBeGreaterThan(0);
    expect(raised()).toEqual([]);
    expect(w.notices).toEqual([]);
  });

  it("when Stripe cannot be reached: never throws, waits only briefly, tells the business once", async () => {
    addSession("cs_1", 11_000);
    w.invoice!.status = "CANCELLED";
    w.stripeDown = true;
    await expect(closeStaleCheckouts("inv_1")).resolves.toBeUndefined();
    await closeStaleCheckouts("inv_1");
    expect(raised().map((r) => r.action)).toEqual(["checkout_close_failed"]);
    expect(told()).toEqual(["u_owner", "u_staff"]);
    expect(w.notices[0].message).toContain("INV-0001");
    expect(w.notices[0].link).toBe("/dashboard/invoices/inv_1");
    for (const c of w.calls) {
      expect(c.options.timeout).toBeLessThanOrEqual(5_000);
      expect(c.options.maxNetworkRetries).toBe(0);
    }
  });

  it("tells the business when a payment was already going through", async () => {
    addSession("cs_1", 11_000, {
      status: "complete",
      payment_intent: { id: "pi_1", status: "processing", latest_charge: null },
    });
    w.invoice!.status = "CANCELLED";
    await closeStaleCheckouts("inv_1");
    expect(w.notices[0]?.message).toMatch(/already being processed/);
  });

  it("never throws when the database cannot be read", async () => {
    w.dbDown = true;
    await expect(closeStaleCheckouts("inv_1")).resolves.toBeUndefined();
    expect(console.error).toHaveBeenCalled();
  });

  it("does not send the notice to someone who may not see prices", async () => {
    addSession("cs_1", 11_000);
    w.blind.add("u_staff");
    w.invoice!.status = "CANCELLED";
    w.stripeDown = true;
    await closeStaleCheckouts("inv_1");
    expect(told()).toEqual(["u_owner"]);
  });

  it("does not send the notice to its maker once they work for another business", async () => {
    addSession("cs_1", 11_000);
    w.worksFor.u_staff = "u_other";
    w.invoice!.status = "CANCELLED";
    w.stripeDown = true;
    await closeStaleCheckouts("inv_1");
    expect(told()).toEqual(["u_owner"]);
  });

  it("never throws when the notice cannot be saved", async () => {
    addSession("cs_1", 11_000);
    w.invoice!.status = "CANCELLED";
    w.stripeDown = w.noticesDown = true;
    await expect(closeStaleCheckouts("inv_1")).resolves.toBeUndefined();
    expect(raised()).toHaveLength(1);
  });
});

describe("a payment that cannot be recorded reaches the business", () => {
  const pay = (account: string) =>
    reconcileInvoicePaymentIntent(
      { id: "evt_1" } as Stripe.Event,
      {
        id: "pi_1",
        status: "succeeded",
        amount_received: 11_000,
        currency: "aud",
        latest_charge: "ch_1",
        created: 1_786_250_000,
        metadata: { type: "invoice", invoiceId: "inv_1", invoiceNumber: "INV-0001", userId: "u_staff" },
      } as unknown as Stripe.PaymentIntent,
      { connectedAccountId: account },
    );

  it.each([
    ["cancelled", { status: "CANCELLED" }],
    ["written off", { status: "WRITTEN_OFF" }],
    ["part paid since", { status: "PARTIALLY_PAID", amountPaid: 4_000, amountDue: 7_000 }],
  ])("%s: still refused, and raised once however often Stripe retries", async (_n, change) => {
    Object.assign(w.invoice!, change);
    await expect(pay("acct_firm")).rejects.toThrow(/does not match invoice/);
    await expect(pay("acct_firm")).rejects.toThrow(/does not match invoice/);
    expect(raised().map((r) => r.action)).toEqual(["payment_not_recorded"]);
    expect(told()).toEqual(["u_owner", "u_staff"]);
    expect(w.notices[0].type).toBe("ERROR");
    expect(w.notices[0].message).toContain("$110.00");
    expect(w.notices[0].message).toContain("pi_1");
    expect(w.recorded.size).toBe(0);
  });

  it("raises nothing for a payment that is recorded, and closes any other open session", async () => {
    addSession("cs_other", 11_000);
    expect((await pay("acct_firm")).kind).toBe("recorded");
    expect(w.notices).toEqual([]);
    expect(w.sessions.get("cs_other")!.status).toBe("expired");
  });

  it("an invoice deleted since: tells the owner of the account that took the money", async () => {
    w.invoice = null;
    expect((await pay("acct_firm")).kind).toBe("orphan");
    expect(told()).toEqual(["u_owner"]);
  });

  it("the business's previous Stripe account: raised, because we opened that session", async () => {
    addSession("cs_1", 11_000, { account: "acct_before" });
    expect((await pay("acct_before")).kind).toBe("account-mismatch");
    expect(told()).toEqual(["u_owner", "u_staff"]);
  });

  it("another firm's account naming this invoice cannot send this business a notice", async () => {
    w.accountOwner.acct_other = "u_other";
    expect((await pay("acct_other")).kind).toBe("account-mismatch");
    expect(told()).toEqual(["u_other"]);
    expect(w.notices[0].link).not.toContain("inv_1");
    expect(w.notices[0].message).not.toContain("INV-0001");
  });

  it("is not told to its maker once they work for another business", async () => {
    w.worksFor.u_staff = "u_other";
    w.invoice!.status = "CANCELLED";
    await expect(pay("acct_firm")).rejects.toThrow(/does not match invoice/);
    expect(told()).toEqual(["u_owner"]);
  });

  // These two outcomes are otherwise answered 200, and Stripe would not send
  // the payment again: a lost notice would leave nobody knowing of the money.
  it.each([
    ["the invoice is gone", "acct_firm", () => void (w.invoice = null)],
    ["the account is not the invoice's", "acct_other", () => void (w.accountOwner.acct_other = "u_other")],
  ])("when %s and the notice cannot be saved: fails, so Stripe sends it again", async (_n, account, set) => {
    set();
    w.noticesDown = true;
    await expect(pay(account)).rejects.toThrow(/could not be told/);
    w.noticesDown = false;
    await pay(account);
    expect(w.notices).toHaveLength(1);
  });

  it("keeps the reason a payment was refused when the notice cannot be saved", async () => {
    w.invoice!.status = "CANCELLED";
    w.noticesDown = true;
    await expect(pay("acct_firm")).rejects.toThrow(/does not match invoice/);
  });

  it("does not ask Stripe to keep retrying when there is nobody to tell", async () => {
    w.invoice = null;
    w.accountOwner = {};
    expect((await pay("acct_firm")).kind).toBe("orphan");
    expect(console.error).toHaveBeenCalled();
  });
});
