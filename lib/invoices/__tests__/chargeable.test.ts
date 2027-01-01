/**
 * One rule decides whether an invoice can be charged and whether a payment
 * against it can be recorded. If the two ever disagree, a customer's money is
 * taken and the webhook refuses to record it.
 *
 * The same table of invoices goes through both checkouts, the public page's
 * Pay now flag and the webhook. Stripe is a double; nothing leaves the test.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type Stripe from "stripe";

const { sessionsCreate, db } = vi.hoisted(() => ({
  sessionsCreate: vi.fn(),
  db: { invoice: {} as Record<string, unknown>, credit: null as object | null },
}));
vi.mock("@/lib/auth/redact-money");
vi.mock("next-auth", () => ({ getServerSession: vi.fn(async () => ({ user: { id: "u_owner" } })) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/auth/own-records", () =>
  import("@/lib/auth/__tests__/helpers/own-records-current-member"),
);
vi.mock("@/lib/stripe", () => ({
  stripe: { checkout: { sessions: { create: sessionsCreate, retrieve: vi.fn(), expire: vi.fn() } } },
}));
vi.mock("@/lib/idempotency", () => ({
  withIdempotency: (_req: unknown, _scope: string, fn: () => unknown) => fn(),
}));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: vi.fn(async () => null) }));
vi.mock("@/lib/invoices/online-payment-availability", () => ({
  ONLINE_PAYMENT_REASON_MESSAGES: {},
  getInvoiceOnlinePayment: vi.fn(async () => ({
    available: true,
    workspaceId: "ws_A",
    stripeAccountId: "acct_firm",
  })),
}));
vi.mock("@/lib/lifecycle/subscribers/invoice-paid", () => ({ onInvoicePaid: vi.fn(async () => ({})) }));
vi.mock("@/lib/invoices/payment-settings", () => ({ howToPayForInvoice: vi.fn(async () => []) }));
vi.mock("@/lib/prisma", () => {
  const prisma = {
    invoice: {
      findFirst: vi.fn(async () => db.invoice),
      findUnique: vi.fn(async () => db.invoice),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    invoiceAuditLog: {
      create: vi.fn(async () => ({ id: "al_1", createdAt: new Date() })),
      findMany: vi.fn(async () => []),
      findFirst: vi.fn(async () => db.credit && { metadata: db.credit }),
    },
    invoicePayment: {
      findUnique: vi.fn(async () => null),
      create: vi.fn(async () => ({ id: "pay_1" })),
    },
    invoicePaymentAllocation: { create: vi.fn(async () => ({})) },
    $transaction: (work: (tx: unknown) => unknown) => work(prisma),
  };
  return { prisma };
});

import { INVOICE_STATUSES } from "@/lib/invoice-status";
import { isChargeable } from "../chargeable";
import { prisma } from "@/lib/prisma";
import { reconcileInvoicePaymentIntent } from "../reconcile-stripe-payment-intent";
import { POST as staffCheckout } from "@/app/api/invoices/[id]/checkout/route";
import { POST as publicCheckout } from "@/app/api/invoices/public/[token]/checkout/route";
import { GET as publicInvoice } from "@/app/api/invoices/public/[token]/route";

const TOKEN = "t".repeat(43);
const invoice = (over: Record<string, unknown>) => ({
  id: "inv_1",
  userId: "u_owner",
  workspaceId: "ws_A",
  workspace: { stripeConnectAccountId: "acct_firm" },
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
  user: null,
  ...over,
});

async function canRecord(): Promise<boolean> {
  const pi = {
    id: "pi_1",
    status: "succeeded",
    amount_received: db.invoice.amountDue,
    currency: "aud",
    latest_charge: "ch_1",
    created: 1_786_250_000,
    metadata: { type: "invoice", invoiceId: "inv_1", invoiceNumber: "INV-0001", userId: "u_owner" },
  } as unknown as Stripe.PaymentIntent;
  try {
    const result = await reconcileInvoicePaymentIntent({ id: "evt_1" } as Stripe.Event, pi, {
      connectedAccountId: "acct_firm",
    });
    return result.kind === "recorded";
  } catch {
    return false;
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  db.credit = null;
  vi.stubEnv("INVOICE_ONLINE_PAYMENT_ENABLED", "true");
  sessionsCreate.mockResolvedValue({ id: "cs_1", url: "https://checkout.stripe.test/cs_1" });
});
afterEach(() => vi.unstubAllEnvs());

const OWING = ["SENT", "VIEWED", "PARTIALLY_PAID", "OVERDUE"];
const CASES: [string, Record<string, unknown>, boolean][] = [
  ...INVOICE_STATUSES.map(
    (status): [string, Record<string, unknown>, boolean] => [status, { status }, OWING.includes(status)],
  ),
  ["part paid, balance adds up", { status: "PARTIALLY_PAID", amountPaid: 4_000, amountDue: 7_000 }, true],
  ["nothing owing", { amountPaid: 11_000, amountDue: 0 }, false],
  ["a negative balance", { amountPaid: 12_000, amountDue: -1_000 }, false],
  ["paid plus owing is not the total (a credit)", { amountPaid: 0, amountDue: 9_000 }, false],
];

describe("what can be charged can be recorded, and nothing else can be charged", () => {
  it.each(CASES)("%s", async (_name, over, chargeable) => {
    db.invoice = invoice(over);
    expect(isChargeable(db.invoice as never), "the rule").toBe(chargeable);

    const staff = await staffCheckout(
      new NextRequest("http://localhost/api/invoices/inv_1/checkout", { method: "POST" }),
      { params: Promise.resolve({ id: "inv_1" }) },
    );
    expect(staff.status, "staff checkout").toBe(chargeable ? 200 : 400);
    expect(sessionsCreate).toHaveBeenCalledTimes(chargeable ? 1 : 0);

    sessionsCreate.mockClear();
    const homeowner = await publicCheckout(
      new NextRequest(`http://localhost/api/invoices/public/${TOKEN}/checkout`, { method: "POST" }),
      { params: Promise.resolve({ token: TOKEN }) },
    );
    expect(homeowner.status, "homeowner checkout").toBe(chargeable ? 200 : 400);
    expect(sessionsCreate).toHaveBeenCalledTimes(chargeable ? 1 : 0);

    const page = await publicInvoice(new NextRequest(`http://localhost/api/invoices/public/${TOKEN}`), {
      params: Promise.resolve({ token: TOKEN }),
    });
    expect((await page.json()).payment.online, "Pay now").toBe(chargeable);

    expect(await canRecord(), "webhook").toBe(chargeable);
  });
});

describe("an invoice with part of it credited in Xero (RA-8807)", () => {
  const partCredited = { status: "PARTIALLY_PAID", amountPaid: 4_000, amountDue: 4_000 };

  it("can be paid online, and the credit is not counted as money received", async () => {
    db.invoice = invoice(partCredited);
    db.credit = { creditCents: 3_000, otherCents: 0 };
    const checkout = await publicCheckout(
      new NextRequest(`http://localhost/api/invoices/public/${TOKEN}/checkout`, { method: "POST" }),
      { params: Promise.resolve({ token: TOKEN }) },
    );
    expect(checkout.status).toBe(200);
    const staff = await staffCheckout(
      new NextRequest("http://localhost/api/invoices/inv_1/checkout", { method: "POST" }),
      { params: Promise.resolve({ id: "inv_1" }) },
    );
    expect(staff.status).toBe(200);
    const page = await publicInvoice(new NextRequest(`http://localhost/api/invoices/public/${TOKEN}`), {
      params: Promise.resolve({ token: TOKEN }),
    });
    expect((await page.json()).payment.online).toBe(true);
    vi.mocked(prisma.invoice.updateMany).mockClear();
    expect(await canRecord()).toBe(true);
    expect(prisma.invoice.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ amountPaid: 8_000, amountDue: 0, status: "PAID" }),
      }),
    );
  });

  it("is refused when the stored credit does not make the balance add up", async () => {
    db.invoice = invoice(partCredited);
    db.credit = { creditCents: 2_000, otherCents: 0 };
    expect(await canRecord()).toBe(false);
  });
});
