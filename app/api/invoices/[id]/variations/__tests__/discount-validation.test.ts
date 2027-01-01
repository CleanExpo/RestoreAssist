/**
 * RA-7705: the discount bound must use the same line maths the variation
 * persists. 0.69 h x $22.50 is $15.53 (decimal HALF_UP); the bound used to be
 * Math.round(0.69 * 2250) = 1552, so a full $15.53 discount was refused.
 */
import { describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("next-auth", () => ({
  getServerSession: vi.fn().mockResolvedValue({ user: { id: "user_1" } }),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/idempotency", () => ({
  withIdempotency: async (
    req: NextRequest,
    _userId: string,
    handler: (raw: string) => Promise<Response>,
  ) => handler(await req.text()),
}));

const { invoiceCreate } = vi.hoisted(() => ({
  invoiceCreate: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
    id: "var_1",
    ...data,
  })),
}));

vi.mock("@/lib/prisma", () => {
  const tx = {
    invoiceSequence: {
      upsert: vi.fn().mockResolvedValue({ prefix: "RA", lastNumber: 2 }),
    },
    invoice: { create: invoiceCreate },
    invoiceAuditLog: { create: vi.fn().mockResolvedValue({}) },
  };
  return {
    prisma: {
      // The money gate re-reads the caller's role; the caller is an owner.
      user: {
        findUnique: vi.fn().mockResolvedValue({ id: "user_1", role: "ADMIN" }),
      },
      invoice: {
        findUnique: vi.fn().mockResolvedValue({
          id: "inv_1",
          invoiceNumber: "RA-2026-0001",
          originalInvoiceId: null,
          currency: "AUD",
          customerName: "Client",
          customerEmail: "client@example.com",
          lineItems: [{ id: "line_1", gstRate: 10 }],
        }),
      },
      $transaction: (fn: (t: typeof tx) => unknown) => fn(tx),
    },
  };
});

import { POST } from "../route";

const line = { description: "Labour", quantity: 1, unitPrice: 10 };

describe("POST /api/invoices/[id]/variations: what was typed", () => {
  it.each([
    ["nothing", null],
    ["a list", []],
    ["a line that is nothing", { lineItems: [null] }],
    ["a quantity with a unit", { lineItems: [{ ...line, quantity: "2h" }] }],
    ["a price in words", { lineItems: [{ ...line, unitPrice: "99c" }] }],
    ["a price too large to keep", { lineItems: [{ ...line, unitPrice: 1_000_000_000_000 }] }],
    ["a discount in words", { lineItems: [line], discountAmount: "5 dollars" }],
  ])("refuses %s, and makes nothing", async (_name, body) => {
    invoiceCreate.mockClear();
    const res = await POST(
      new NextRequest("http://localhost/api/invoices/inv_1/variations", {
        method: "POST",
        body: JSON.stringify(body),
        headers: { "content-type": "application/json" },
      }),
      { params: Promise.resolve({ id: "inv_1" }) },
    );
    expect(res.status).toBe(400);
    expect(invoiceCreate).not.toHaveBeenCalled();
  });
});

describe("POST /api/invoices/[id]/variations: discount bound", () => {
  it("accepts a full discount equal to the line's decimal-rounded subtotal (0.69 x $22.50 = $15.53)", async () => {
    const res = await POST(
      new NextRequest("http://localhost/api/invoices/inv_1/variations", {
        method: "POST",
        body: JSON.stringify({
          lineItems: [
            { description: "Labour", quantity: 0.69, unitPrice: 22.5, gstRate: 10 },
          ],
          discountAmount: "15.53",
        }),
        headers: { "content-type": "application/json" },
      }),
      { params: Promise.resolve({ id: "inv_1" }) },
    );

    expect(res.status).toBe(201);
    const data = invoiceCreate.mock.calls[0][0].data as {
      subtotalExGST: number;
      totalIncGST: number;
      lineItems: { create: Array<{ subtotal: number }> };
    };
    expect(data.lineItems.create[0].subtotal).toBe(1553);
    expect(data.subtotalExGST).toBe(0);
    expect(data.totalIncGST).toBe(0);
  });
});
