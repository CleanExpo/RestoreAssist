/**
 * RA-9280, RA-8070 — a variation belongs to its original invoice: the same
 * currency, and that invoice's GST rate when the request names none.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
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

const { invoiceCreate, findInvoice } = vi.hoisted(() => ({
  invoiceCreate: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
    id: "var_1",
    ...data,
  })),
  findInvoice: vi.fn(),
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
      user: {
        findUnique: vi.fn().mockResolvedValue({ id: "user_1", role: "ADMIN" }),
      },
      invoice: { findUnique: findInvoice },
      $transaction: (fn: (t: typeof tx) => unknown) => fn(tx),
    },
  };
});

import { POST } from "../route";

// Braces: a function returned from beforeEach would be run as a cleanup.
beforeEach(() => {
  invoiceCreate.mockClear();
});

describe("POST /api/invoices/[id]/variations", () => {
  it.each([
    ["NZD", 15, 11_500],
    ["AUD", 10, 11_000],
    ["AUD", 0, 10_000],
  ])("keeps a %s invoice at %i% GST", async (currency, gstRate, total) => {
    findInvoice.mockResolvedValue({
      id: "inv_1",
      invoiceNumber: "RA-2026-0001",
      originalInvoiceId: null,
      currency,
      customerName: "Client",
      customerEmail: "client@example.com",
      lineItems: [{ id: "line_1", gstRate }],
    });

    const res = await POST(
      new NextRequest("http://localhost/api/invoices/inv_1/variations", {
        method: "POST",
        body: JSON.stringify({
          lineItems: [
            { description: "Extra room", quantity: 1, unitPrice: 100 },
          ],
        }),
        headers: { "content-type": "application/json" },
      }),
      { params: Promise.resolve({ id: "inv_1" }) },
    );

    expect(res.status).toBe(201);
    expect(invoiceCreate.mock.calls[0][0].data).toMatchObject({
      currency,
      totalIncGST: total,
      amountDue: total,
    });
  });
});
