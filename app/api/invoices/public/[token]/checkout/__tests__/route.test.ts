import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

/**
 * Homeowner pays from the public invoice link (founder, 17/12/2026). The
 * money must land in the restorer's own connected account, the webhook must
 * be able to reconcile it (metadata.userId = invoice owner), and an invalid,
 * expired, paid or not-enabled invoice must never reach Stripe.
 */

const { sessionsCreate, onlinePayment } = vi.hoisted(() => ({
  sessionsCreate: vi.fn(),
  onlinePayment: vi.fn(),
}));
vi.mock("@/lib/stripe", () => ({ stripe: { checkout: { sessions: { create: sessionsCreate } } } }));
vi.mock("@/lib/idempotency", () => ({
  withIdempotency: (_req: unknown, _scope: string, fn: () => unknown) => fn(),
}));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: vi.fn(async () => null) }));
vi.mock("@/lib/invoices/online-payment-availability", () => ({
  getInvoiceOnlinePayment: (...a: unknown[]) => onlinePayment(...a),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    invoice: { findFirst: vi.fn(), findUnique: vi.fn() },
    invoiceAuditLog: { create: vi.fn(), findMany: vi.fn(async () => []), findFirst: vi.fn(async () => null) },
  },
}));

import { prisma } from "@/lib/prisma";
import { POST } from "../route";

const TOKEN = "t".repeat(43);
const p = prisma as unknown as {
  invoice: { findFirst: ReturnType<typeof vi.fn>; findUnique: ReturnType<typeof vi.fn> };
  invoiceAuditLog: { create: ReturnType<typeof vi.fn> };
};

const invoice = (over: Record<string, unknown> = {}) => ({
  id: "inv_1",
  userId: "u_owner",
  workspaceId: "ws_A",
  status: "SENT",
  totalIncGST: 330_000,
  amountPaid: 0,
  amountDue: 330_000,
  currency: "AUD",
  invoiceNumber: "INV-0001",
  customerName: "Test Customer",
  customerEmail: "customer@example.com",
  publicToken: TOKEN,
  publicTokenExpiresAt: new Date(Date.now() + 86_400_000),
  ...over,
});

const call = (token = TOKEN) =>
  POST(new NextRequest(`http://localhost/api/invoices/public/${token}/checkout`, { method: "POST" }), {
    params: Promise.resolve({ token }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  sessionsCreate.mockResolvedValue({ id: "cs_test_1", url: "https://checkout.stripe.test/cs_test_1" });
  onlinePayment.mockResolvedValue({ available: true, workspaceId: "ws_A", stripeAccountId: "acct_firm" });
  p.invoice.findFirst.mockResolvedValue(invoice());
  p.invoice.findUnique.mockResolvedValue(invoice());
});

describe("POST /api/invoices/public/[token]/checkout", () => {
  it("charges the restorer's own connected account, reconcilable by the webhook", async () => {
    const res = await call();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ url: "https://checkout.stripe.test/cs_test_1" });
    const [params, opts] = sessionsCreate.mock.calls[0];
    expect(opts).toEqual({ stripeAccount: "acct_firm" });
    expect(params.application_fee_amount).toBeUndefined();
    expect(params.line_items[0].price_data.unit_amount).toBe(330_000);
    expect(params.metadata).toMatchObject({ type: "invoice", invoiceId: "inv_1", userId: "u_owner" });
    expect(params.payment_intent_data.metadata.userId).toBe("u_owner");
    expect(params.success_url).toContain(`/invoices/public/${TOKEN}?payment=success`);
  });

  it("never reaches Stripe for a wrong or expired link", async () => {
    p.invoice.findFirst.mockResolvedValueOnce(invoice({ publicToken: "x".repeat(43) }));
    expect((await call()).status).toBe(404);
    p.invoice.findFirst.mockResolvedValueOnce(invoice({ publicTokenExpiresAt: new Date(Date.now() - 1000) }));
    expect((await call()).status).toBe(404);
    expect(sessionsCreate).not.toHaveBeenCalled();
  });

  it("never reaches Stripe when the restorer has not enabled online payment", async () => {
    onlinePayment.mockResolvedValueOnce({ available: false, reason: "NOT_CONNECTED" });
    const res = await call();
    expect(res.status).toBe(409);
    expect(JSON.stringify(await res.json())).not.toContain("Stripe account");
    expect(sessionsCreate).not.toHaveBeenCalled();
  });

  it("refuses a paid, draft, cancelled, written-off or refunded invoice", async () => {
    for (const over of [
      { status: "PAID" },
      { amountDue: 0 },
      { status: "DRAFT" },
      { status: "CANCELLED" },
      { status: "WRITTEN_OFF" },
      { status: "REFUNDED" },
    ]) {
      p.invoice.findFirst.mockResolvedValueOnce(invoice(over));
      expect((await call()).status).toBe(400);
    }
    expect(sessionsCreate).not.toHaveBeenCalled();
  });

  it("rejects a malformed token without a database read", async () => {
    expect((await call("short")).status).toBe(404);
    expect(p.invoice.findFirst).not.toHaveBeenCalled();
  });
});
