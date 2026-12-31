import { describe, expect, it, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/gst/resolve-user-gst", () => ({
  resolveUserGstTreatment: vi.fn().mockResolvedValue({
    country: "AU",
    rate: 0.1,
    ratePercent: 10,
    currency: "AUD",
    percentLabel: "10%",
    xeroTaxType: "OUTPUT",
    myobTaxCode: "GST",
    qboTaxRateName: "GST",
  }),
}));

// withIdempotency just runs the handler with the raw request body when no
// Idempotency-Key header is present. Stub it to that behaviour so the test
// exercises the financial-calculation path directly.
vi.mock("@/lib/idempotency", () => ({
  getIdempotencyKey: () => ({ ok: true, key: null }),
  withIdempotency: (
    request: NextRequest,
    _userId: string,
    handler: (rawBody: string) => Promise<Response>,
  ) => request.text().then((body) => handler(body)),
}));

const txSequenceUpsert = vi.fn();
const txInvoiceCreate = vi.fn();
const txAuditCreate = vi.fn();

vi.mock("@/lib/prisma", () => ({
  prisma: {
    // The money gate re-reads the caller's role; the caller is an owner.
    user: { findUnique: vi.fn().mockResolvedValue({ id: "u_1", role: "ADMIN" }) },
    $transaction: vi.fn(async (cb: any) =>
      cb({
        invoiceSequence: { upsert: txSequenceUpsert },
        invoice: { create: txInvoiceCreate },
        invoiceAuditLog: { create: txAuditCreate },
      }),
    ),
  },
}));

import { getServerSession } from "next-auth";
import { POST } from "../route";

const mockSession = getServerSession as unknown as ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.clearAllMocks();
  mockSession.mockResolvedValue({ user: { id: "u_1" } });
  txSequenceUpsert.mockResolvedValue({ prefix: "RA", lastNumber: 1 });
  txInvoiceCreate.mockImplementation(async (arg: any) => ({
    id: "inv_1",
    ...arg.data,
    lineItems: [],
  }));
});

const postReq = (body: unknown) =>
  new NextRequest("http://localhost/api/invoices", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json", "Idempotency-Key": "k" },
  });

describe("POST /api/invoices line-item unit prices", () => {
  it("refuses part of a cent instead of rounding or cutting it", async () => {
    const res = await POST(
      postReq({
        customerName: "Acme",
        customerEmail: "acme@example.com",
        dueDate: "2026-01-31",
        lineItems: [{ description: "Drying", quantity: 1, unitPrice: 1099.9 }],
      }),
    );

    expect(res.status).toBe(400);
    expect((await res.json()).error.fields).toHaveProperty("lineItems.0.unitPrice");
    expect(txInvoiceCreate).not.toHaveBeenCalled();
  });
});
