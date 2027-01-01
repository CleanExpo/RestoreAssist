/**
 * D-02 (audit 2026-12-21) — founder ruling R2, Phill McGurk, 21/12/2026:
 * "Every licence (A$99/month) can record a payment / mark an invoice paid
 * (e.g. bank transfer) without the A$11 Payments add-on. The Payments add-on
 * keeps online card payments only."
 *
 * Before this, POST /api/invoices/[id]/payments answered 402 ADDON_REQUIRED to
 * any workspace without the add-on, and the close-job gate needs the invoice
 * PAID, so a business paid by bank transfer could not finish a job (JF10)
 * without buying a second product.
 *
 * Proven here:
 *   1. a current licence with NO Payments add-on records a bank payment (201)
 *      and the invoice becomes PAID;
 *   2. the add-on is not even consulted for a manual payment;
 *   3. a lapsed licence (CANCELED / PAST_DUE / expired trial) is still refused
 *      with 402 before any ledger write;
 *   4. once the payment is reconciled, the job-close gate is satisfied.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";
import { InspectionStatus } from "@prisma/client";

vi.mock("@/lib/auth/redact-money");
vi.mock("@/lib/auth/own-records", () =>
  import("@/lib/auth/__tests__/helpers/own-records-current-member"),
);
vi.mock("@/lib/organization-credits", () => ({ resourceBillsToCaller: async () => true }));
vi.mock("@/lib/invoices/checkout-session", () => ({ closeStaleCheckouts: async () => undefined }));

const getServerSession = vi.fn();
const requireAddon = vi.fn();
const requireActiveSubscription = vi.fn();
const transaction = vi.fn();
const tx = vi.hoisted(() => ({
  invoice: { findUnique: vi.fn(), updateMany: vi.fn() },
  invoicePayment: {
    create: vi.fn(),
    aggregate: vi.fn(async () => ({ _max: { paymentDate: null } })),
  },
  invoicePaymentAllocation: { create: vi.fn() },
  invoiceAuditLog: { create: vi.fn(), findFirst: vi.fn(async () => null) },
}));

vi.mock("next-auth", () => ({
  getServerSession: (...args: unknown[]) => getServerSession(...args),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/entitlements", () => ({
  requireAddon: (...args: unknown[]) => requireAddon(...args),
}));
vi.mock("@/lib/billing/subscription-gate", () => ({
  requireActiveSubscription: (...args: unknown[]) =>
    requireActiveSubscription(...args),
}));
vi.mock("@/lib/idempotency", () => ({
  MAX_BODY_CACHE_BYTES: 1_000_000,
  getIdempotencyKey: () => ({ ok: true, key: null }),
  withIdempotency: async (
    request: NextRequest,
    _scope: string,
    handler: (body: string) => Promise<Response>,
  ) => handler(await request.text()),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    invoice: { findUnique: async () => ({ userId: "user_1", createdAt: new Date() }) },
    $transaction: (...args: unknown[]) => transaction(...args),
  },
}));

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { POST } from "../route";
import { canTransition } from "@/lib/lifecycle/inspection-state-machine";

function bankPayment(amount: number) {
  return new NextRequest("http://localhost/api/invoices/invoice_1/payments", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Idempotency-Key": "payment-key-1" },
    body: JSON.stringify({
      amount,
      expectedAmountDue: 110_000,
      paymentMethod: "BANK_TRANSFER",
      reference: "EFT-0001",
    }),
  });
}
const params = { params: Promise.resolve({ id: "invoice_1" }) };

const sentInvoice = {
  id: "invoice_1",
  userId: "user_1",
  status: "SENT",
  currency: "AUD",
  totalIncGST: 110_000,
  amountPaid: 0,
  amountDue: 110_000,
  paidDate: null,
};

beforeEach(() => {
  vi.clearAllMocks();
  getServerSession.mockResolvedValue({ user: { id: "user_1" } });
  // The workspace has NOT bought the Payments add-on.
  requireAddon.mockResolvedValue({
    allowed: false,
    reason: "NOT_ENTITLED",
    sku: "PAYMENTS",
    response: NextResponse.json(
      { error: "add-on required", code: "ADDON_REQUIRED" },
      { status: 402 },
    ),
  });
  // ...but it has a current A$99 licence.
  requireActiveSubscription.mockResolvedValue(null);
  transaction.mockImplementation(
    async (handler: (client: typeof tx) => Promise<unknown>) => handler(tx),
  );
  tx.invoice.findUnique
    .mockResolvedValueOnce(sentInvoice)
    .mockResolvedValueOnce({
      ...sentInvoice,
      status: "PAID",
      amountPaid: 110_000,
      amountDue: 0,
      lineItems: [],
      payments: [{ id: "payment_1" }],
    });
  tx.invoice.updateMany.mockResolvedValue({ count: 1 });
  tx.invoicePayment.create.mockResolvedValue({ id: "payment_1" });
  tx.invoicePaymentAllocation.create.mockResolvedValue({ id: "alloc_1" });
  tx.invoiceAuditLog.create.mockResolvedValue({ id: "audit_1" });
});

describe("D-02 — every licence can record a manual payment", () => {
  it("records a bank transfer on a licence without the Payments add-on and marks the invoice PAID", async () => {
    const res = await POST(bankPayment(110_000), params);

    expect(res.status).toBe(201);
    expect(tx.invoice.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "PAID", amountDue: 0 }),
      }),
    );
    expect(tx.invoicePayment.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ paymentMethod: "BANK_TRANSFER" }),
    });
  });

  it("checks the licence, not the Payments add-on, for a manual payment", async () => {
    await POST(bankPayment(110_000), params);
    expect(requireActiveSubscription).toHaveBeenCalledWith("user_1");
    expect(requireAddon).not.toHaveBeenCalled();
  });

  it("refuses a lapsed licence with 402 before any ledger write", async () => {
    requireActiveSubscription.mockResolvedValue(
      NextResponse.json(
        { error: "Active subscription required", upgradeRequired: true },
        { status: 402 },
      ),
    );

    const res = await POST(bankPayment(110_000), params);

    expect(res.status).toBe(402);
    expect(transaction).not.toHaveBeenCalled();
    expect(tx.invoicePayment.create).not.toHaveBeenCalled();
  });

  it("the paid, reconciled invoice satisfies the job-close gate", async () => {
    const res = await POST(bankPayment(110_000), params);
    const body = (await res.json()) as { invoice: { status: string } };
    expect(body.invoice.status).toBe("PAID");

    const ctx = {
      invoiceStatus: body.invoice.status as "PAID",
      // The manual payment is reconciled through PATCH
      // /api/invoices/payments/[id], which needs no add-on either.
      invoiceHasUnreconciledPayment: false,
      reportStatus: "COMPLETED" as const,
      reportDeliveredAt: new Date("2026-12-20T00:00:00Z"),
      handoverCompletedAt: null,
    };
    expect(
      canTransition(InspectionStatus.IN_BILLING, InspectionStatus.CLOSED, ctx),
      // handover_pending is a soft gap, never a blocker.
    ).toMatchObject({ ok: true });
  });

  it("the reconcile route that clears the close gate has no add-on gate", () => {
    const src = readFileSync(
      join(__dirname, "..", "..", "..", "payments", "[id]", "route.ts"),
      "utf8",
    );
    expect(src).toContain("getServerSession");
    expect(src).not.toMatch(/requireAddon|PAYMENTS_SKU/);
  });
});
