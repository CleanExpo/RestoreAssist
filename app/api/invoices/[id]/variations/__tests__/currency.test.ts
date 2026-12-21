/**
 * RA-8070: a variation keeps its parent invoice's currency.
 *
 * The create data never set `currency`, so every variation fell back to the
 * column default "AUD". An NZ customer was then charged in AUD by Stripe, Xero
 * got an AUD invoice carrying 15% GST lines, and one draft edit re-taxed every
 * line at 10%, because each of those reads the stored currency.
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

const { invoiceCreate, invoiceFindUnique } = vi.hoisted(() => ({
  invoiceCreate: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
    id: "var_1",
    ...data,
  })),
  invoiceFindUnique: vi.fn(),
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
      invoice: { findUnique: invoiceFindUnique },
      $transaction: (fn: (t: typeof tx) => unknown) => fn(tx),
    },
  };
});

import { POST } from "../route";

function parent(currency: string, exchangeRate: number | null, gstRate: number) {
  return {
    id: "inv_1",
    invoiceNumber: "RA-2026-0001",
    originalInvoiceId: null,
    currency,
    exchangeRate,
    customerName: "Client",
    customerEmail: "client@example.com",
    lineItems: [{ id: "line_1", gstRate }],
  };
}

function createVariation(gstRate: number) {
  return POST(
    new NextRequest("http://localhost/api/invoices/inv_1/variations", {
      method: "POST",
      body: JSON.stringify({
        lineItems: [{ description: "Extra drying day", quantity: 1, unitPrice: 1000, gstRate }],
      }),
      headers: { "content-type": "application/json" },
    }),
    { params: Promise.resolve({ id: "inv_1" }) },
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("POST /api/invoices/[id]/variations: currency", () => {
  it("stores an NZD parent's variation as NZD, with the parent's exchange rate", async () => {
    invoiceFindUnique.mockResolvedValue(parent("NZD", 1.08, 15));

    const res = await createVariation(15);

    expect(res.status).toBe(201);
    const data = invoiceCreate.mock.calls[0][0].data as Record<string, unknown>;
    expect(data.currency).toBe("NZD");
    expect(data.exchangeRate).toBe(1.08);
    // 15% on $1,000, unchanged by this fix.
    expect(data.gstAmount).toBe(15_000);
  });

  it("still stores an AUD parent's variation as AUD", async () => {
    invoiceFindUnique.mockResolvedValue(parent("AUD", 1, 10));

    const res = await createVariation(10);

    expect(res.status).toBe(201);
    const data = invoiceCreate.mock.calls[0][0].data as Record<string, unknown>;
    expect(data.currency).toBe("AUD");
    expect(data.gstAmount).toBe(10_000);
  });

  it("leaves the exchange rate to the column default when the parent has none", async () => {
    invoiceFindUnique.mockResolvedValue(parent("NZD", null, 15));

    await createVariation(15);

    const data = invoiceCreate.mock.calls[0][0].data as Record<string, unknown>;
    expect(data.currency).toBe("NZD");
    expect(data).not.toHaveProperty("exchangeRate");
  });
});
