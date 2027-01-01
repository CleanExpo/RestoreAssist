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
  }),
}));
// The key is kept elsewhere; run the handler on the raw body.
vi.mock("@/lib/idempotency", async (original) => ({
  ...(await original<typeof import("@/lib/idempotency")>()),
  getIdempotencyKey: () => ({ ok: true, key: "k" }),
  completeIdempotentSuccessInTransaction: async () => true,
  withIdempotency: async (
    req: NextRequest,
    _userId: string,
    handler: (raw: string) => Promise<Response>,
  ) => handler(await req.text()),
}));

const {
  txSequenceUpsert,
  txInvoiceCreate,
  txAuditCreate,
  invoiceFindFirst,
  sequenceUpsert,
  $transaction,
} = vi.hoisted(() => ({
  txSequenceUpsert: vi.fn(),
  txInvoiceCreate: vi.fn(),
  txAuditCreate: vi.fn(),
  invoiceFindFirst: vi.fn(),
  sequenceUpsert: vi.fn(),
  $transaction: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    // The money gate re-reads the caller's role; the caller is an owner.
    user: { findUnique: vi.fn().mockResolvedValue({ id: "u_1", role: "ADMIN" }) },
    invoice: { findFirst: invoiceFindFirst },
    invoiceSequence: { upsert: sequenceUpsert },
    $transaction,
  },
}));

import { getServerSession } from "next-auth";
import { prisma } from "@/lib/prisma";
import { POST } from "../route";

const mockSession = getServerSession as unknown as ReturnType<typeof vi.fn>;
const p = prisma as unknown as {
  $transaction: ReturnType<typeof vi.fn>;
};

beforeEach(() => {
  vi.clearAllMocks();
  mockSession.mockResolvedValue({ user: { id: "u_1" } });
  txSequenceUpsert.mockResolvedValue({ prefix: "RA", lastNumber: 1 });
  txAuditCreate.mockResolvedValue({});
  $transaction.mockImplementation(async (cb: any) =>
    cb({
      invoiceSequence: { upsert: txSequenceUpsert },
      invoice: { create: txInvoiceCreate },
      invoiceAuditLog: { create: txAuditCreate },
    }),
  );
});

const postReq = (body: unknown) =>
  new NextRequest("http://localhost/api/invoices", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json", "Idempotency-Key": "k" },
  });

const validBase = {
  customerName: "Acme",
  customerEmail: "a@acme.test",
  invoiceDate: "2026-07-01",
  dueDate: "2026-08-01",
};

describe("POST /api/invoices numeric validation", () => {
  it("rejects non-numeric quantity with 400 and does NOT persist", async () => {
    const res = await POST(
      postReq({
        ...validBase,
        lineItems: [{ description: "Drying", quantity: "abc", unitPrice: 10000 }],
      }),
    );

    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error.code).toBe("VALIDATION");
    expect(p.$transaction).not.toHaveBeenCalled();
    expect(txInvoiceCreate).not.toHaveBeenCalled();
  });

  it("rejects missing unitPrice with 400 and does NOT persist", async () => {
    const res = await POST(
      postReq({
        ...validBase,
        lineItems: [{ description: "Drying", quantity: 2 }],
      }),
    );

    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe("VALIDATION");
    expect(p.$transaction).not.toHaveBeenCalled();
  });

  it("rejects negative quantity with 400", async () => {
    const res = await POST(
      postReq({
        ...validBase,
        lineItems: [{ description: "Drying", quantity: -1, unitPrice: 10000 }],
      }),
    );

    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe("VALIDATION");
    expect(p.$transaction).not.toHaveBeenCalled();
  });

  it("rejects an invalid GST rate with 400 instead of throwing", async () => {
    const res = await POST(
      postReq({
        ...validBase,
        lineItems: [
          {
            description: "Drying",
            quantity: 1,
            unitPrice: 10000,
            gstRate: "not-a-rate",
          },
        ],
      }),
    );

    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe("VALIDATION");
    expect(p.$transaction).not.toHaveBeenCalled();
  });

  it("rejects a discountAmount larger than the subtotal with 400", async () => {
    const res = await POST(
      postReq({
        ...validBase,
        lineItems: [{ description: "Drying", quantity: 1, unitPrice: 10000 }],
        discountAmount: 999999,
      }),
    );

    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe("VALIDATION");
    expect(p.$transaction).not.toHaveBeenCalled();
  });

  it("rejects a discountPercentage above 100 with 400", async () => {
    const res = await POST(
      postReq({
        ...validBase,
        lineItems: [{ description: "Drying", quantity: 1, unitPrice: 10000 }],
        discountPercentage: 150,
      }),
    );

    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe("VALIDATION");
    expect(p.$transaction).not.toHaveBeenCalled();
  });

  it("accepts valid line items and persists correct, finite totals", async () => {
    let captured: any;
    txInvoiceCreate.mockImplementation(async (arg: any) => {
      captured = arg;
      return { id: "inv_1", ...arg.data, lineItems: [] };
    });

    const res = await POST(
      postReq({
        ...validBase,
        // qty 2 x $100.00 (10000 cents) = 20000 ex GST, GST 2000, total 22000.
        lineItems: [{ description: "Drying", quantity: 2, unitPrice: 10000 }],
      }),
    );

    expect(res.status).toBe(201);
    expect(p.$transaction).toHaveBeenCalledOnce();

    const data = captured.data;
    expect(data.subtotalExGST).toBe(20000);
    expect(data.gstAmount).toBe(2000);
    expect(data.totalIncGST).toBe(22000);
    expect(data.amountDue).toBe(22000);
    for (const v of [
      data.subtotalExGST,
      data.gstAmount,
      data.totalIncGST,
      data.amountDue,
    ]) {
      expect(Number.isFinite(v)).toBe(true);
    }
  });
});

describe("POST /api/invoices discount and shipping", () => {
  const line = { description: "Drying", quantity: 1, unitPrice: 1650 };
  const post = async (sent: object) => {
    let saved: any;
    txInvoiceCreate.mockImplementation(async (arg: any) => {
      saved = arg.data;
      return { id: "inv_1", invoiceNumber: "RA-1", ...arg.data, lineItems: [] };
    });
    const res = await POST(postReq({ ...validBase, lineItems: [line], ...sent }));
    return { status: res.status, saved };
  };

  it("saves the total the form shows when GST lands on a half cent", async () => {
    // $16.50 less 30% is $11.55, and 10% of that is 115.5 cents.
    const { status, saved } = await post({ discountPercentage: 30 });
    expect(status).toBe(201);
    expect(saved).toMatchObject({
      subtotalExGST: 1155,
      gstAmount: 116,
      totalIncGST: 1271,
      amountDue: 1271,
    });
  });

  it("saves only the discount it used when both are sent", async () => {
    const { saved } = await post({ discountAmount: 150, discountPercentage: 30 });
    expect(saved).toMatchObject({
      discountAmount: 150,
      discountPercentage: null,
      subtotalExGST: 1500,
      totalIncGST: 1650,
    });
  });

  it.each([
    { discountAmount: 10.5 },
    { shippingAmount: 10.5 },
    { shippingAmount: 2 ** 31 },
    { lineItems: [{ ...line, unitPrice: 2_000_000_000 }] },
    { lineItems: "Drying" },
  ])("refuses what cannot be saved (%o)", async (sent) => {
    const { status } = await post(sent);
    expect(status).toBe(400);
    expect(txInvoiceCreate).not.toHaveBeenCalled();
  });

  it("refuses an empty body", async () => {
    expect((await POST(postReq(null))).status).toBe(400);
  });
});
