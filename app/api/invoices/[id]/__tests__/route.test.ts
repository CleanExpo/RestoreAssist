import { describe, expect, it, vi, beforeEach } from "vitest";

// RA-8494: the caller here may see money; the money rule is proven in
// technician-no-money.test.ts (see lib/auth/__mocks__/redact-money.ts).
vi.mock("@/lib/auth/own-records", () =>
  import("@/lib/auth/__tests__/helpers/own-records-current-member"),
);
vi.mock("@/lib/auth/redact-money");
import { NextRequest } from "next/server";

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/audit-log", () => ({ recordMutationAudit: vi.fn() }));

const txInvoiceUpdate = vi.fn();
const txSavedLines = vi.fn();
const txAuditCreate = vi.fn();
const txSavedAdjustments = vi.fn();
const txLineTotals = vi.fn();

vi.mock("@/lib/prisma", () => ({
  prisma: {
    invoice: { findUnique: vi.fn() },
    invoiceLineItem: { findMany: vi.fn() },
    $transaction: vi.fn(async (cb: any) =>
      cb({
        // D-025 row lock; its effect is proven in the DB integration test.
        // RA-8273: the row lock now returns the locked status row.
        $queryRaw: vi.fn().mockResolvedValue([{ status: "DRAFT" }]),
        invoiceLineItem: {
          findMany: txSavedLines,
          aggregate: txLineTotals,
        },
        invoice: {
          update: txInvoiceUpdate,
          findUniqueOrThrow: txSavedAdjustments,
        },
        invoiceAuditLog: { create: txAuditCreate },
      }),
    ),
  },
}));

import { getServerSession } from "next-auth";
import { prisma } from "@/lib/prisma";
import { PUT } from "../route";

const mockSession = getServerSession as unknown as ReturnType<typeof vi.fn>;
const p = prisma as unknown as {
  invoice: { findUnique: ReturnType<typeof vi.fn> };
  invoiceLineItem: { findMany: ReturnType<typeof vi.fn> };
  $transaction: ReturnType<typeof vi.fn>;
};

beforeEach(() => {
  vi.clearAllMocks();
  mockSession.mockResolvedValue({ user: { id: "u_1" } });
  txSavedLines.mockResolvedValue([]);
  p.invoiceLineItem.findMany.mockResolvedValue([]);
  txSavedAdjustments.mockResolvedValue({
    updatedAt: new Date(OPENED),
    discountAmount: null,
    discountPercentage: null,
    shippingAmount: null,
  });
  txLineTotals.mockResolvedValue({ _sum: { subtotal: 20000, gstAmount: 2000 } });
  // Existing DRAFT invoice owned by the user.
  p.invoice.findUnique.mockResolvedValue({
    id: "inv_1",
    userId: "u_1",
    status: "DRAFT",
    currency: "AUD",
    invoiceNumber: "INV-0001",
    subtotalExGST: 20000,
  });
});

/** Only the version the caller opened is changed. */
const OPENED = "2026-10-03T01:00:00.000Z";
const putReq = (body: any) =>
  new NextRequest("http://localhost/api/invoices/inv_1", {
    method: "PUT",
    body: JSON.stringify({ expectedUpdatedAt: OPENED, ...body }),
    headers: { "content-type": "application/json" },
  });

const params = Promise.resolve({ id: "inv_1" });

describe("PUT /api/invoices/[id] line-item numeric validation", () => {
  it("rejects non-numeric quantity with 400 and does NOT persist", async () => {
    const res = await PUT(putReq({
      lineItems: [{ description: "Drying", quantity: "abc", unitPrice: 10000 }],
    }), { params });

    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error.code).toBe("VALIDATION");
    // Invoice never written — no corruption.
    expect(p.$transaction).not.toHaveBeenCalled();
    expect(txInvoiceUpdate).not.toHaveBeenCalled();
  });

  it("rejects missing unitPrice with 400 and does NOT persist", async () => {
    const res = await PUT(putReq({
      lineItems: [{ description: "Drying", quantity: 2 }],
    }), { params });

    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error.code).toBe("VALIDATION");
    expect(p.$transaction).not.toHaveBeenCalled();
  });

  it("rejects negative quantity with 400", async () => {
    const res = await PUT(putReq({
      lineItems: [{ description: "Drying", quantity: -1, unitPrice: 10000 }],
    }), { params });

    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error.code).toBe("VALIDATION");
    expect(p.$transaction).not.toHaveBeenCalled();
  });

  // RA-7650: a generated invoice can carry a negative "Rounding" line, and the
  // draft must still save.
  it("saves a draft carrying the negative Rounding line it was generated with", async () => {
    p.invoiceLineItem.findMany.mockResolvedValue([{ id: "rounding", subtotal: -268 }]);
    txSavedLines.mockResolvedValue([{ id: "rounding", gstRate: 10 }]);
    let captured: any;
    txInvoiceUpdate.mockImplementation(async (arg: any) => {
      captured = arg;
      return { id: "inv_1", ...arg.data, lineItems: [] };
    });

    const res = await PUT(
      putReq({
        lineItems: [
          { description: "Drying", quantity: 1, unitPrice: 11177 },
          {
            id: "rounding",
            description: "Rounding",
            category: "Rounding",
            quantity: 1,
            unitPrice: -268,
          },
        ],
      }),
      { params },
    );

    expect(res.status).toBe(200);
    expect(captured.data.subtotalExGST).toBe(10909);
    expect(captured.data.gstAmount).toBe(1091);
    expect(captured.data.totalIncGST).toBe(12000);
  });

  it("still rejects a negative price on any other line", async () => {
    const res = await PUT(
      putReq({
        lineItems: [
          { description: "Drying", quantity: 1, unitPrice: 11177 },
          { description: "Credit", quantity: 1, unitPrice: -268 },
        ],
      }),
      { params },
    );

    expect(res.status).toBe(400);
    expect(p.$transaction).not.toHaveBeenCalled();
  });

  it("rejects Rounding lines that take the invoice below zero", async () => {
    p.invoiceLineItem.findMany.mockResolvedValue([{ id: "rounding", subtotal: -268 }]);
    txSavedLines.mockResolvedValue([{ id: "rounding", gstRate: 10 }]);
    const res = await PUT(
      putReq({
        lineItems: [
          { description: "Drying", quantity: 1, unitPrice: 100 },
          {
            id: "rounding",
            description: "Rounding",
            category: "Rounding",
            quantity: 1,
            unitPrice: -268,
          },
        ],
      }),
      { params },
    );

    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toMatch(/less than zero/);
    expect(txInvoiceUpdate).not.toHaveBeenCalled();
  });

  it("accepts valid line items and persists correct, finite totals", async () => {
    let captured: any;
    txInvoiceUpdate.mockImplementation(async (arg: any) => {
      captured = arg;
      return { id: "inv_1", ...arg.data, lineItems: [] };
    });

    const res = await PUT(putReq({
      // qty 2 x $100.00 (10000 cents) = 20000 ex GST, GST 2000, total 22000.
      lineItems: [{ description: "Drying", quantity: 2, unitPrice: 10000 }],
    }), { params });

    expect(res.status).toBe(200);
    expect(p.$transaction).toHaveBeenCalledOnce();

    const data = captured.data;
    expect(data.subtotalExGST).toBe(20000);
    expect(data.gstAmount).toBe(2000);
    expect(data.totalIncGST).toBe(22000);
    expect(data.amountDue).toBe(22000);
    // No NaN anywhere in the persisted totals.
    for (const v of [data.subtotalExGST, data.gstAmount, data.totalIncGST, data.amountDue]) {
      expect(Number.isFinite(v)).toBe(true);
    }
  });

  it("scales per-item GST on discount instead of recomputing at flat 10% for mixed-rate items", async () => {
    let captured: any;
    txInvoiceUpdate.mockImplementation(async (arg: any) => {
      captured = arg;
      return { id: "inv_1", ...arg.data, lineItems: [] };
    });

    const res = await PUT(putReq({
      lineItems: [
        // GST-free item: $100.00 ex GST, 0 GST.
        { description: "GST-free labour", quantity: 1, unitPrice: 10000, gstRate: 0 },
        // Standard-rated item: $100.00 ex GST, $10.00 GST.
        { description: "Materials", quantity: 1, unitPrice: 10000, gstRate: 10 },
      ],
      // 10% off the $200.00 ex-GST subtotal.
      discountPercentage: 10,
    }), { params });

    expect(res.status).toBe(200);
    const data = captured.data;
    // Subtotal 20000 - 2000 discount = 18000.
    expect(data.subtotalExGST).toBe(18000);
    // Accumulated GST was 1000 (only the standard item). Scaled by 18000/20000 = 900.
    // A flat-10%-of-subtotal recompute would wrongly yield 1800.
    expect(data.gstAmount).toBe(900);
    expect(data.totalIncGST).toBe(18900);
    expect(data.amountDue).toBe(18900);
  });

  it("refuses part of a cent instead of rounding or cutting it", async () => {
    const res = await PUT(putReq({
      lineItems: [{ description: "Drying", quantity: 1, unitPrice: 1099.9 }],
    }), { params });

    expect(res.status).toBe(400);
    expect(txInvoiceUpdate).not.toHaveBeenCalled();
  });

  it("uses the stored NZD invoice currency for newly supplied default-rate items", async () => {
    p.invoice.findUnique.mockResolvedValue({
      id: "inv_1",
      userId: "u_1",
      status: "DRAFT",
      currency: "NZD",
      invoiceNumber: "INV-0001",
      subtotalExGST: 10000,
    });

    let captured: any;
    txInvoiceUpdate.mockImplementation(async (arg: any) => {
      captured = arg;
      return { id: "inv_1", ...arg.data, lineItems: [] };
    });

    const res = await PUT(putReq({
      lineItems: [{ description: "Drying", quantity: 1, unitPrice: 10000 }],
    }), { params });

    expect(res.status).toBe(200);
    expect(captured.data.subtotalExGST).toBe(10000);
    expect(captured.data.gstAmount).toBe(1500);
    expect(captured.data.totalIncGST).toBe(11500);
    expect(captured.data.amountDue).toBe(11500);
  });
});

describe("PUT /api/invoices/[id] adjustment-only validation (no lineItems)", () => {
  it("rejects an oversized discountAmount with 400 and does NOT persist", async () => {
    const res = await PUT(putReq({
      // existing invoice subtotal (mocked) is 20000; this discount exceeds it.
      discountAmount: 999999,
    }), { params });

    expect(res.status).toBe(400);
    const json = await res.json();
    // Refused for the discount itself, checked against the locked figures.
    expect(json.error).toMatchObject({ code: "VALIDATION", fields: { discountAmount: expect.any(String) } });
    expect(p.$transaction).toHaveBeenCalledOnce();
    // Invoice never written — no corrupt discount reaches the ledger export.
    expect(txInvoiceUpdate).not.toHaveBeenCalled();
  });

  it("accepts a valid adjustment-only PUT and persists it", async () => {
    let captured: any;
    txInvoiceUpdate.mockImplementation(async (arg: any) => {
      captured = arg;
      return { id: "inv_1", ...arg.data, lineItems: [] };
    });

    const res = await PUT(putReq({
      discountAmount: 500,
    }), { params });

    expect(res.status).toBe(200);
    expect(p.$transaction).toHaveBeenCalledOnce();
    expect(txInvoiceUpdate).toHaveBeenCalledOnce();
    expect(captured.data.discountAmount).toBe(500);
  });

  const save = async (body: unknown) => {
    let data: any;
    txInvoiceUpdate.mockImplementation(async (arg: any) => {
      data = arg.data;
      return { id: "inv_1", ...arg.data, lineItems: [] };
    });
    const res = await PUT(putReq(body), { params });
    expect(res.status).toBe(200);
    return data;
  };

  it("moves the totals and the amount due with the discount", async () => {
    const data = await save({ discountAmount: 500 });
    expect(data).toMatchObject({
      discountAmount: 500,
      subtotalExGST: 19500,
      gstAmount: 1950,
      totalIncGST: 21450,
      amountDue: 21450,
    });
  });

  it("keeps a saved discount in the totals when only shipping changes", async () => {
    txSavedAdjustments.mockResolvedValue({
      updatedAt: new Date(OPENED),
      discountAmount: 5000,
      discountPercentage: null,
      shippingAmount: 0,
    });
    const data = await save({ shippingAmount: 1000 });
    expect(data).toMatchObject({
      discountAmount: 5000,
      shippingAmount: 1000,
      subtotalExGST: 16000,
      gstAmount: 1600,
      totalIncGST: 17600,
    });
  });

  it("clears a saved amount when a percentage replaces it", async () => {
    txSavedAdjustments.mockResolvedValue({
      updatedAt: new Date(OPENED),
      discountAmount: 5000,
      discountPercentage: null,
      shippingAmount: null,
    });
    const data = await save({ discountPercentage: 10 });
    expect(data).toMatchObject({
      discountAmount: null,
      discountPercentage: 10,
      totalIncGST: 19800,
    });
  });

  it("leaves the totals alone when no adjustment is sent", async () => {
    const data = await save({ notes: "Gate code changed" });
    expect(data).not.toHaveProperty("totalIncGST");
    expect(data).not.toHaveProperty("discountAmount");
  });
});

describe("PUT /api/invoices/[id] from a copy opened earlier", () => {
  const opened = "2026-10-03T01:00:00.000Z";
  const lineItems = [{ description: "Drying", quantity: 1, unitPrice: 20000 }];
  const savedAt = (at: string) =>
    txSavedAdjustments.mockResolvedValue({
      updatedAt: new Date(at),
      discountAmount: null,
      discountPercentage: null,
      shippingAmount: null,
    });
  const put = (body: object) =>
    PUT(putReq({ ...body, expectedUpdatedAt: opened }), { params });

  it.each([{ lineItems }, { notes: "Gate code changed" }])(
    "keeps the newer version and writes nothing (%o)",
    async (body) => {
      savedAt("2026-10-03T01:05:00.000Z");
      expect((await put(body)).status).toBe(409);
      expect(txInvoiceUpdate).not.toHaveBeenCalled();
    },
  );

  it.each([{ lineItems }, { notes: "Gate code changed" }])(
    "saves over the version that was opened (%o)",
    async (body) => {
      savedAt(opened);
      txInvoiceUpdate.mockResolvedValue({ id: "inv_1", lineItems: [] });
      expect((await put(body)).status).toBe(200);
      expect(txInvoiceUpdate).toHaveBeenCalledOnce();
    },
  );

  it.each([{ lineItems }, { notes: "Gate code changed" }, { discountAmount: 500 }])(
    "refuses a page that does not say which version it opened (%o)",
    async (body) => {
      const res = await PUT(putReq({ ...body, expectedUpdatedAt: undefined }), { params });
      expect(res.status).toBe(409);
      expect(p.$transaction).not.toHaveBeenCalled();
    },
  );

  it("takes the public link off when the invoice goes to someone else", async () => {
    txInvoiceUpdate.mockResolvedValue({ id: "inv_1", lineItems: [] });
    await put({ customerEmail: "next@example.com", customerConfirmed: true });
    expect(txInvoiceUpdate.mock.calls[0][0].data).toMatchObject({
      publicToken: null,
      publicTokenExpiresAt: null,
    });
    await put({ notes: "Gate code changed" });
    expect(txInvoiceUpdate.mock.calls[1][0].data).not.toHaveProperty("publicToken");
  });

  it("refuses the same line sent twice", async () => {
    const line = { id: "l1", description: "Drying", quantity: 1, unitPrice: 100 };
    txSavedLines.mockResolvedValue([{ id: "l1", gstRate: 10 }]);
    txInvoiceUpdate.mockResolvedValue({ id: "inv_1", lineItems: [] });
    // One of it is a line of this invoice, and is saved.
    expect((await put({ lineItems: [line] })).status).toBe(200);
    txInvoiceUpdate.mockClear();
    expect((await put({ lineItems: [line, line] })).status).toBe(400);
    expect(txInvoiceUpdate).not.toHaveBeenCalled();
  });

  it("refuses lines whose GST takes the invoice below zero", async () => {
    p.invoiceLineItem.findMany.mockResolvedValue([{ id: "r", subtotal: -10000 }]);
    txSavedLines.mockResolvedValue([{ id: "r", gstRate: 10 }]);
    txInvoiceUpdate.mockResolvedValue({ id: "inv_1", lineItems: [] });
    const withRounding = (gstRate: number) =>
      put({
        lineItems: [
          { description: "GST-free", quantity: 1, unitPrice: 10000, gstRate: 0 },
          { id: "r", description: "Rounding", category: "Rounding", quantity: 1, unitPrice: -10000, gstRate },
        ],
      });
    // The invoice's own Rounding line is taken, and only its GST is refused.
    expect((await withRounding(0)).status).toBe(200);
    txInvoiceUpdate.mockClear();
    const res = await withRounding(10);
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toMatch(/less than zero/);
    expect(txInvoiceUpdate).not.toHaveBeenCalled();
  });

  it("refuses a version that is not a date", async () => {
    const res = await PUT(putReq({ expectedUpdatedAt: "yesterday" }), { params });
    expect(res.status).toBe(400);
  });
});

describe("PUT /api/invoices/[id] lines already on the invoice", () => {
  it("changes them in place, adds new ones and removes the rest", async () => {
    txSavedLines.mockResolvedValue([
      { id: "kept", gstRate: 10 },
      { id: "retaxed", gstRate: 10 },
      { id: "gone", gstRate: 10 },
    ]);
    let sent: any;
    txInvoiceUpdate.mockImplementation(async (arg: any) => {
      sent = arg.data.lineItems;
      return { id: "inv_1", lineItems: [] };
    });
    const line = { description: "Drying", quantity: 1, unitPrice: 20000 };
    const res = await PUT(
      putReq({
        lineItems: [
          { ...line, id: "kept", gstRate: 10 },
          { ...line, id: "retaxed", gstRate: 0 },
          { ...line, gstRate: 10 },
          { ...line, id: "", gstRate: 10 },
        ],
      }),
      { params },
    );
    expect(res.status).toBe(200);
    expect(sent.deleteMany).toEqual({ id: { in: ["gone"] } });
    expect(sent.update.map((u: any) => u.where.id)).toEqual(["kept", "retaxed"]);
    // Nothing the form does not show is written, so the database keeps it.
    for (const field of ["taxType", "xeroAccountCode", "unit", "discountAmount"]) {
      expect(sent.update[0].data).not.toHaveProperty(field);
    }
    expect(sent.update[0].data.estimateLineItemId).toBeUndefined();
    expect(sent.update[1].data.taxType).toBe("EXEMPTOUTPUT");
    expect(sent.create).toHaveLength(2);
    expect(sent.create.every((c: any) => !("id" in c))).toBe(true);
  });
});

describe("PUT /api/invoices/[id] new lines with a saved discount", () => {
  const lineItems = [{ description: "Drying", quantity: 1, unitPrice: 20000 }];
  const save = async (body: unknown) => {
    let data: any;
    txInvoiceUpdate.mockImplementation(async (arg: any) => {
      data = arg.data;
      return { id: "inv_1", ...arg.data, lineItems: [] };
    });
    const res = await PUT(putReq(body), { params });
    return { status: res.status, data };
  };
  beforeEach(() => {
    txSavedAdjustments.mockResolvedValue({
      updatedAt: new Date(OPENED),
      discountAmount: 5000,
      discountPercentage: null,
      shippingAmount: 1000,
    });
  });

  it("takes the saved discount and shipping into the total when they are not sent", async () => {
    const { data } = await save({ lineItems });
    expect(data).toMatchObject({
      discountAmount: 5000,
      shippingAmount: 1000,
      totalIncGST: 17600,
      amountDue: 17600,
    });
  });

  it("clears them when they are sent empty", async () => {
    const { data } = await save({
      lineItems,
      discountAmount: null,
      discountPercentage: null,
      shippingAmount: null,
    });
    expect(data).toMatchObject({
      discountAmount: null,
      discountPercentage: null,
      shippingAmount: null,
      totalIncGST: 22000,
    });
  });

  it("refuses new lines worth less than the saved discount, and writes nothing", async () => {
    const { status } = await save({
      lineItems: [{ description: "Call out", quantity: 1, unitPrice: 4000 }],
    });
    expect(status).toBe(400);
    expect(txInvoiceUpdate).not.toHaveBeenCalled();
  });
});
