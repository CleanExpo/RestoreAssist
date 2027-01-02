import { beforeEach, describe, expect, it, vi } from "vitest";

// RA-8494: the caller here may see money; the money rule is proven in
// technician-no-money.test.ts (see lib/auth/__mocks__/redact-money.ts).
vi.mock("@/lib/auth/own-records", () =>
  import("@/lib/auth/__tests__/helpers/own-records-current-member"),
);
vi.mock("@/lib/auth/redact-money");
import { NextRequest } from "next/server";

const getServerSession = vi.fn();
const requireAddon = vi.fn();
const transaction = vi.fn();
const tx = vi.hoisted(() => ({
  invoice: { findUnique: vi.fn(), updateMany: vi.fn() },
  invoicePayment: {
    create: vi.fn(),
    aggregate: vi.fn(async () => ({ _max: { paymentDate: null as Date | null } })),
  },
  invoicePaymentAllocation: { create: vi.fn() },
  invoiceAuditLog: { create: vi.fn(), findFirst: vi.fn(async () => null as object | null) },
}));

vi.mock("next-auth", () => ({
  getServerSession: (...args: unknown[]) => getServerSession(...args),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/entitlements", () => ({
  requireAddon: (...args: unknown[]) => requireAddon(...args),
}));
// Whose business the invoice bills to is proven in entitlement-gate.test.ts.
vi.mock("@/lib/organization-credits", () => ({ resourceBillsToCaller: async () => true }));
vi.mock("@/lib/idempotency", () => ({
  MAX_BODY_CACHE_BYTES: 1_000_000,
  getIdempotencyKey: () => ({ ok: true, key: null }),
  withIdempotency: async (
    request: NextRequest,
    _scope: string,
    handler: (body: string) => Promise<Response>,
  ) => handler(await request.text()),
}));
const checkout = vi.hoisted(() => ({
  expire: vi.fn(),
  retrieve: vi.fn(),
  notice: vi.fn(async (_args: { data: { message: string } }) => ({})),
  saved: null as Record<string, unknown> | null,
}));
vi.mock("@/lib/stripe", () => ({
  stripe: { checkout: { sessions: { expire: checkout.expire, retrieve: checkout.retrieve } } },
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: async () => ({ organization: { country: "AU", timezone: "Australia/Brisbane" } }) },
    // The first read (selects createdAt) finds the caller's own invoice. The
    // other is the payment-page check, after the payment is saved.
    invoice: {
      findUnique: async ({ select }: { select: Record<string, unknown> }) =>
        select.createdAt
          ? { userId: "user_1", createdAt: new Date() }
          : checkout.saved,
    },
    invoiceAuditLog: {
      create: async () => ({}),
      findMany: async () => [
        {
          id: "al_1",
          createdAt: new Date(),
          metadata: { sessionId: "cs_1", amount: 10_000, connectedAccountId: "acct_firm" },
        },
      ],
    },
    notification: { create: checkout.notice },
    $transaction: (...args: unknown[]) => transaction(...args),
  },
}));

import { INVOICE_STATUSES } from "@/lib/invoice-status";
import { POST } from "../route";

const headers = { "Content-Type": "application/json", "Idempotency-Key": "payment-key-1" };

/** `shown` is the balance on the screen. */
function request(amount: number, shown = 10_000) {
  return new NextRequest("http://localhost/api/invoices/invoice_1/payments", {
    method: "POST",
    headers,
    body: JSON.stringify({
      amount,
      expectedAmountDue: shown,
      paymentMethod: "BANK_TRANSFER",
      reference: "BANK-123",
    }),
  });
}

const params = { params: Promise.resolve({ id: "invoice_1" }) };

function invoice(amountPaid: number, amountDue: number) {
  return {
    id: "invoice_1",
    userId: "user_1",
    status: amountDue === 10_000 ? "SENT" : "PARTIALLY_PAID",
    currency: "AUD",
    totalIncGST: 10_000,
    amountPaid,
    amountDue,
    paidDate: null,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  getServerSession.mockResolvedValue({ user: { id: "user_1" } });
  requireAddon.mockResolvedValue({
    allowed: true,
    sku: "PAYMENTS",
    workspaceId: "workspace_1",
  });
  transaction.mockImplementation(
    async (handler: (transactionClient: typeof tx) => Promise<unknown>) =>
      handler(tx),
  );
  tx.invoice.updateMany.mockResolvedValue({ count: 1 });
  tx.invoicePayment.create.mockResolvedValue({ id: "payment_1" });
  tx.invoicePaymentAllocation.create.mockResolvedValue({ id: "allocation_1" });
  tx.invoiceAuditLog.create.mockResolvedValue({ id: "audit_1" });
});

describe("POST /api/invoices/[id]/payments — accounting integrity", () => {
  it("records payment, allocation, and invoice totals in one serializable transaction", async () => {
    tx.invoice.findUnique
      .mockResolvedValueOnce(invoice(0, 10_000))
      .mockResolvedValueOnce({
        ...invoice(4_000, 6_000),
        lineItems: [],
        payments: [{ id: "payment_1" }],
      });

    const response = await POST(request(4_000), params);

    expect(response.status).toBe(201);
    expect(transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: "Serializable",
    });
    expect(tx.invoice.updateMany).toHaveBeenCalledWith({
      where: {
        id: "invoice_1",
        userId: "user_1",
        amountPaid: 0,
        amountDue: 10_000,
      },
      data: {
        amountPaid: 4_000,
        amountDue: 6_000,
        status: "PARTIALLY_PAID",
        paidDate: null,
      },
    });
    expect(tx.invoicePayment.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        amount: 4_000,
        currency: "AUD",
        invoiceId: "invoice_1",
        userId: "user_1",
        reconciled: false,
      }),
    });
    expect(tx.invoicePaymentAllocation.create).toHaveBeenCalledWith({
      data: {
        paymentId: "payment_1",
        invoiceId: "invoice_1",
        allocatedAmount: 4_000,
      },
    });
  });

  it.each([
    ["closes the open payment page for the old balance", true],
    ["still records the payment when Stripe cannot be reached, and says so", false],
  ])("%s", async (_name, stripeUp) => {
    tx.invoice.findUnique
      .mockResolvedValueOnce(invoice(0, 10_000))
      .mockResolvedValueOnce(invoice(4_000, 6_000));
    checkout.saved = {
      ...invoice(4_000, 6_000),
      invoiceNumber: "INV-0001",
      workspace: { ownerId: "user_1" },
    };
    const down = async () => {
      throw new Error("connect ETIMEDOUT");
    };
    // The page is closed only once the payment has been committed.
    let committed = false;
    transaction.mockImplementation(async (handler: (c: typeof tx) => Promise<unknown>) => {
      const result = await handler(tx);
      committed = true;
      return result;
    });
    checkout.expire.mockImplementation(async () => {
      expect(committed).toBe(true);
      return stripeUp ? {} : down();
    });
    checkout.retrieve.mockImplementation(down);

    const response = await POST(request(4_000), params);

    expect(response.status).toBe(201);
    expect(checkout.expire).toHaveBeenCalledWith(
      "cs_1",
      {},
      expect.objectContaining({ stripeAccount: "acct_firm" }),
    );
    expect(checkout.notice).toHaveBeenCalledTimes(stripeUp ? 0 : 1);
    checkout.saved = null;
  });

  it("refuses an unknown payment method as the caller's input, before any ledger write", async () => {
    const response = await POST(
      new NextRequest("http://localhost/api/invoices/invoice_1/payments", {
        method: "POST",
        headers,
        body: JSON.stringify({
          amount: 5_000,
          paymentMethod: "EFT",
          reference: "BANK-123",
          expectedAmountDue: 10_000,
        }),
      }),
      params,
    );

    expect(response.status).toBe(400);
    expect(transaction).not.toHaveBeenCalled();
    expect(tx.invoicePayment.create).not.toHaveBeenCalled();
  });

  it("rejects an over-allocation before creating ledger rows", async () => {
    tx.invoice.findUnique.mockResolvedValueOnce(invoice(6_000, 4_000));

    checkout.saved = { ...invoice(6_000, 4_000), invoiceNumber: "INV-1", workspace: null };
    checkout.expire.mockResolvedValue({});

    const response = await POST(request(5_000, 4_000), params);

    expect(response.status).toBe(400);
    // This may be the retry of a payment saved just before the server stopped,
    // so the page for the old balance is closed here too.
    expect(checkout.expire).toHaveBeenCalledTimes(1);
    expect(tx.invoice.updateMany).not.toHaveBeenCalled();
    expect(tx.invoicePayment.create).not.toHaveBeenCalled();
    expect(tx.invoicePaymentAllocation.create).not.toHaveBeenCalled();
  });

  it("records the rest of an invoice partly credited in Xero (RA-8807)", async () => {
    tx.invoice.findUnique.mockResolvedValue(invoice(4_000, 4_000));
    tx.invoiceAuditLog.findFirst.mockResolvedValueOnce({ metadata: { creditCents: 2_000, otherCents: 0 } });
    await POST(request(4_000, 4_000), params);
    expect(tx.invoice.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ amountPaid: 8_000, amountDue: 0, status: "PAID" }),
      }),
    );
  });

  it("fails closed when the stored invoice balance is inconsistent", async () => {
    tx.invoice.findUnique.mockResolvedValueOnce(invoice(4_000, 5_000));

    const response = await POST(request(1_000), params);

    expect(response.status).toBe(409);
    expect(tx.invoice.updateMany).not.toHaveBeenCalled();
    expect(tx.invoicePayment.create).not.toHaveBeenCalled();
    expect(tx.invoicePaymentAllocation.create).not.toHaveBeenCalled();
  });

  it("retries a lost CAS and rejects against the fresh concurrent balance", async () => {
    tx.invoice.findUnique
      .mockResolvedValueOnce(invoice(0, 10_000))
      .mockResolvedValueOnce(invoice(6_000, 4_000));
    tx.invoice.updateMany.mockResolvedValueOnce({ count: 0 });

    const response = await POST(request(5_000), params);

    expect(response.status).toBe(400);
    expect(transaction).toHaveBeenCalledTimes(2);
    expect(tx.invoice.findUnique).toHaveBeenCalledTimes(2);
    expect(tx.invoicePayment.create).not.toHaveBeenCalled();
    expect(tx.invoicePaymentAllocation.create).not.toHaveBeenCalled();
  });

  it.each([
    ["without a key", { "Content-Type": "application/json" }, { expectedAmountDue: 10_000 }],
    ["without the balance it showed", headers, {}],
    ["with a balance that is not an amount", headers, { expectedAmountDue: "10000" }],
  ])("records nothing for a page from before this rule, %s", async (_name, sent, shown) => {
    tx.invoice.findUnique.mockResolvedValue(invoice(0, 10_000));
    const response = await POST(
      new NextRequest("http://localhost/api/invoices/invoice_1/payments", {
        method: "POST",
        headers: sent as Record<string, string>,
        body: JSON.stringify({ amount: 4_000, paymentMethod: "CASH", ...shown }),
      }),
      params,
    );
    expect(response.status).toBe(409);
    expect((await response.json()).error.message).toMatch(/Reload it/);
    expect(tx.invoicePayment.create).not.toHaveBeenCalled();
  });

  it.each(INVOICE_STATUSES)("takes a payment on a %s invoice only while it is outstanding", async (status) => {
    tx.invoice.findUnique.mockResolvedValue({ ...invoice(0, 10_000), status });
    const response = await POST(request(4_000), params);
    const open = ["SENT", "VIEWED", "PARTIALLY_PAID", "OVERDUE"].includes(status);
    expect(response.status).toBe(open ? 201 : 400);
    expect(tx.invoicePayment.create).toHaveBeenCalledTimes(open ? 1 : 0);
  });

  it("returns a conflict after repeated concurrent balance changes", async () => {
    tx.invoice.findUnique.mockResolvedValue(invoice(0, 10_000));
    tx.invoice.updateMany.mockResolvedValue({ count: 0 });

    const response = await POST(request(5_000), params);

    expect(response.status).toBe(409);
    expect(transaction).toHaveBeenCalledTimes(3);
    expect(tx.invoicePayment.create).not.toHaveBeenCalled();
    expect(tx.invoicePaymentAllocation.create).not.toHaveBeenCalled();
  });
});

it.each([
  ["the day it came, not the day it was written down", "2026-11-03", null, "2026-11-03"],
  ["the day of a later payment already recorded", "2026-11-03", "2026-11-20", "2026-11-20"],
])("is paid in full on %s", async (_name, paymentDate, earlier, expected) => {
  tx.invoicePayment.aggregate.mockResolvedValue({ _max: { paymentDate: earlier && new Date(earlier) } });
  tx.invoice.findUnique
    .mockResolvedValueOnce(invoice(4_000, 6_000))
    .mockResolvedValueOnce({ ...invoice(10_000, 0), lineItems: [], payments: [] });
  const res = await POST(
    new NextRequest("http://localhost/api/invoices/invoice_1/payments", {
      method: "POST",
      headers,
      body: JSON.stringify({ amount: 6_000, expectedAmountDue: 6_000, paymentMethod: "CASH", paymentDate }),
    }),
    params,
  );
  expect(res.status).toBe(201);
  const { data } = tx.invoice.updateMany.mock.calls[0][0];
  expect(data.status).toBe("PAID");
  expect(data.paidDate.toISOString().slice(0, 10)).toBe(expected);
});

it.each([
  ["the day that was written, whatever zone comes after it", "2026-11-03T00:00:00+10:00", 201],
  ["today where the business is", "2026-12-02", 201],
  ["a day that has not come there", "2026-12-03", 400],
])("takes a payment on %s", async (_name, paymentDate, status) => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-01T14:30:00Z") });
  try {
    tx.invoice.findUnique.mockResolvedValue({ ...invoice(0, 10_000), lineItems: [], payments: [] });
    const res = await POST(
      new NextRequest("http://localhost/api/invoices/invoice_1/payments", {
        method: "POST",
        headers,
        body: JSON.stringify({ amount: 1_000, expectedAmountDue: 10_000, paymentMethod: "CASH", paymentDate }),
      }),
      params,
    );
    expect(res.status).toBe(status);
    if (status === 400) expect(tx.invoicePayment.create).not.toHaveBeenCalled();
    else
      expect(tx.invoicePayment.create.mock.calls[0][0].data.paymentDate).toEqual(
        new Date(`${paymentDate.slice(0, 10)}T00:00:00Z`),
      );
  } finally {
    vi.useRealTimers();
  }
});
