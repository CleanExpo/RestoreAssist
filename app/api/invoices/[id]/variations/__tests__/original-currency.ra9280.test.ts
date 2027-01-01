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
vi.mock("@/lib/idempotency", async (actual) => ({
  ...(await actual<typeof import("@/lib/idempotency")>()),
  completeIdempotentSuccessInTransaction: async () => true,
  withIdempotency: async (
    req: NextRequest,
    _userId: string,
    handler: (raw: string) => Promise<Response>,
  ) => handler(await req.text()),
}));

const { invoiceCreate, findInvoice, auditCreate } = vi.hoisted(() => ({
  auditCreate: vi.fn(async (_: { data: { invoiceId: string } }) => ({})),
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
    $queryRaw: async () => [],
    invoice: { create: invoiceCreate, findUnique: async () => ({ updatedAt: new Date("2026-12-01T00:00:00Z") }) },
    invoiceAuditLog: { create: auditCreate },
  };
  return {
    prisma: {
      user: {
        findUnique: vi.fn().mockResolvedValue({ id: "user_1", role: "ADMIN" }),
      },
      invoice: { findUnique: findInvoice, findMany: async () => [] },
      $transaction: (fn: (t: typeof tx) => unknown) => fn(tx),
    },
  };
});

import { GET, POST } from "../route";

// Braces: a function returned from beforeEach would be run as a cleanup.
beforeEach(() => {
  invoiceCreate.mockClear();
  auditCreate.mockClear();
});

const original = (currency: string, gstRates: number[]) => ({
  id: "inv_1",
  invoiceNumber: "RA-2026-0001",
  originalInvoiceId: null,
  updatedAt: new Date("2026-12-01T00:00:00Z"),
  currency,
  customerName: "Client",
  customerEmail: "client@example.com",
  lineItems: gstRates.map((gstRate, n) => ({ id: `line_${n}`, gstRate })),
});
/** An older variation of it: GST-free, stored as AUD, sent to someone else. */
const olderVariation = {
  ...original("AUD", [0]),
  id: "var_0",
  invoiceNumber: "RA-2026-0001-V",
  originalInvoiceId: "inv_1",
  customerEmail: "someone.else@example.com",
};

async function create(id: string, invoice: object, line: object = {}) {
  const records: Record<string, object> = {
    inv_1: invoice,
    var_0: olderVariation,
  };
  findInvoice.mockImplementation(
    async ({ where }: { where: { id: string } }) => records[where.id] ?? null,
  );
  const res = await POST(
    new NextRequest(`http://localhost/api/invoices/${id}/variations`, {
      method: "POST",
      body: JSON.stringify({
        expectedUpdatedAt: "2026-12-01T00:00:00.000Z",
        lineItems: [
          { description: "Extra room", quantity: 1, unitPrice: 100, ...line },
        ],
      }),
      headers: { "content-type": "application/json", "Idempotency-Key": "variation-1" },
    }),
    { params: Promise.resolve({ id }) },
  );
  return { status: res.status, data: invoiceCreate.mock.calls[0]?.[0].data };
}

describe("POST /api/invoices/[id]/variations", () => {
  it.each([
    ["NZD", [15], 11_500],
    ["AUD", [10], 11_000],
    ["AUD", [0], 10_000],
    ["AUD", [15], 11_500], // an older invoice: its stored rate, not today's
    ["NZD", [], 11_500], // an original with no lines: its currency's rate
  ])("keeps a %s invoice with rates %j", async (currency, rates, total) => {
    const { status, data } = await create("inv_1", original(currency, rates));
    expect(status).toBe(201);
    expect(data).toMatchObject({ currency, totalIncGST: total, amountDue: total });
  });

  it("belongs to the original when opened from another variation", async () => {
    const { status, data } = await create("var_0", original("NZD", [15]));
    expect(status).toBe(201);
    expect(data).toMatchObject({
      originalInvoiceId: "inv_1",
      currency: "NZD",
      totalIncGST: 11_500,
      customerEmail: "client@example.com",
    });
    expect(auditCreate.mock.calls.map(([a]) => a.data.invoiceId)).toEqual([
      "var_1",
      "inv_1",
    ]);
  });

  it.each([
    [15, 11_500],
    [0, 10_000],
  ])("takes a named rate of %i as an edit would", async (gstRate, total) => {
    const { data } = await create("inv_1", original("NZD", [15]), { gstRate });
    expect(data).toMatchObject({ currency: "NZD", totalIncGST: total });
  });

  it.each([10, [], false, true, "15%"])("refuses a rate of %j, which an edit would too", async (gstRate) => {
    const { status } = await create("inv_1", original("NZD", [15]), { gstRate });
    expect(status).toBe(400);
    expect(invoiceCreate).not.toHaveBeenCalled();
  });

  it.each(["", null])("reads a blank rate (%j) as none named", async (gstRate) => {
    const { data } = await create("inv_1", original("AUD", [0]), { gstRate });
    expect(data).toMatchObject({ totalIncGST: 10_000 });
  });

  it("refuses an original in another currency", async () => {
    const { status } = await create("inv_1", original("USD", [10]));
    expect(status).toBe(400);
    expect(invoiceCreate).not.toHaveBeenCalled();
  });
});

describe("an original the caller may not see", () => {
  // The child is the caller's own; its original belongs to someone else.
  const params = { params: Promise.resolve({ id: "var_0" }) };
  const url = "http://localhost/api/invoices/var_0/variations";

  beforeEach(() => {
    findInvoice.mockImplementation(async ({ where }: { where: object }) => {
      const { id, ...scope } = where as { id: string };
      if (id === "var_0") return olderVariation;
      return Object.keys(scope).length ? null : original("NZD", [15]);
    });
  });

  it("is not returned with its variations", async () => {
    const res = await GET(new NextRequest(url), params);
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain("client@example.com");
  });

  it("cannot be given a new variation", async () => {
    const res = await POST(
      new NextRequest(url, {
        method: "POST",
        body: JSON.stringify({
          lineItems: [{ description: "x", quantity: 1, unitPrice: 1 }],
        }),
      }),
      params,
    );
    expect(res.status).toBe(404);
    expect(invoiceCreate).not.toHaveBeenCalled();
  });
});
