import { describe, expect, it, vi, beforeEach } from "vitest";

// Gap 3 follow-up. Kept apart from route.test.ts so the row lock can be
// stubbed here (its effect is proven in the DB integration test).
vi.mock("@/lib/auth/redact-money");
import { NextRequest } from "next/server";

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/audit-log", () => ({ recordMutationAudit: vi.fn() }));
vi.mock("@/lib/invoices/checkout-session", () => ({ closeStaleCheckouts: vi.fn() }));
vi.mock("@/lib/invoices/lock-invoice-for-mutation", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  lockInvoiceForMutation: vi.fn().mockResolvedValue({ status: "DRAFT" }),
}));

const txInvoiceUpdate = vi.fn();
const OPENED = "2026-12-17T01:00:00.000Z";
const txAuditCreate = vi.fn();
const txLineItemFindMany = vi.fn();
const txConsumableUpdateMany = vi.fn();
const txReceiptUpdateMany = vi.fn();
const txInvoiceDelete = vi.fn();

vi.mock("@/lib/prisma", () => ({
  prisma: {
    invoice: { findUnique: vi.fn() },
    invoiceLineItem: { findMany: vi.fn().mockResolvedValue([]) },
    user: { findUnique: vi.fn().mockResolvedValue({ id: "u_1", organizationLeftAt: null }) },
    $transaction: vi.fn(async (cb: any) =>
      cb({
        invoiceLineItem: { findMany: txLineItemFindMany },
        jobConsumableUsage: { updateMany: txConsumableUpdateMany },
        jobExpenseReceipt: { updateMany: txReceiptUpdateMany },
        invoice: {
          update: txInvoiceUpdate,
          delete: txInvoiceDelete,
          findUniqueOrThrow: vi.fn().mockResolvedValue({
            updatedAt: new Date(OPENED),
            discountAmount: null,
            discountPercentage: null,
            shippingAmount: null,
          }),
        },
        invoiceAuditLog: { create: txAuditCreate },
      }),
    ),
  },
}));

import { getServerSession } from "next-auth";
import { prisma } from "@/lib/prisma";
import { PUT, DELETE } from "../route";

const mockSession = getServerSession as unknown as ReturnType<typeof vi.fn>;
const p = prisma as unknown as { invoice: { findUnique: ReturnType<typeof vi.fn> } };

beforeEach(() => {
  vi.clearAllMocks();
  mockSession.mockResolvedValue({ user: { id: "u_1" } });
  p.invoice.findUnique.mockResolvedValue({
    id: "inv_1",
    userId: "u_1",
    status: "DRAFT",
    currency: "AUD",
    invoiceNumber: "INV-0001",
    subtotalExGST: 20000,
    updatedAt: new Date(OPENED),
  });
});

const putReq = (body: unknown) =>
  new NextRequest("http://localhost/api/invoices/inv_1", {
    method: "PUT",
    body: JSON.stringify({ expectedUpdatedAt: OPENED, ...(body as object) }),
    headers: { "content-type": "application/json" },
  });

const params = Promise.resolve({ id: "inv_1" });

/** A line already on the invoice, as the database holds it. */
const saved = (id: string, kind: string | null = null, source: string | null = null) => ({
  id,
  gstRate: 10,
  estimateLineItemId: null,
  jobItemSourceKind: kind,
  jobItemSourceId: source,
});
const line = (id: string | undefined, over: object = {}) => ({
  id,
  description: "Line",
  quantity: 1,
  unitPrice: 5000,
  ...over,
});
const lineWrites = () => txInvoiceUpdate.mock.calls[0][0].data.lineItems;

// Gap 3 follow-up: removing a consumable or receipt line by editing the
// invoice puts that item back to unbilled; keeping it keeps it billed here.
describe("PUT /api/invoices/[id] job consumables and receipts", () => {
  beforeEach(() => {
    txInvoiceUpdate.mockImplementation(async (arg: any) => ({ id: "inv_1", ...arg.data, lineItems: [] }));
    txLineItemFindMany.mockResolvedValue([
      saved("l_use", "consumable", "use_1"),
      saved("l_rcp", "receipt", "rcp_1"),
      saved("l_rcp2", "receipt", "rcp_1"),
      saved("l_plain"),
    ]);
  });

  it("releases an item whose lines were all removed, only from this invoice", async () => {
    const res = await PUT(putReq({ lineItems: [line("l_plain"), line("l_rcp")] }), { params });
    expect(res.status).toBe(200);
    expect(txConsumableUpdateMany).toHaveBeenCalledWith({
      where: { id: { in: ["use_1"] }, billedInvoiceId: "inv_1" },
      data: { billedInvoiceId: null },
    });
    expect(txReceiptUpdateMany).not.toHaveBeenCalled();
    expect(lineWrites().deleteMany).toEqual({ id: { in: ["l_use", "l_rcp2"] } });
  });

  it("keeps an item billed while one of its lines stays, so it can't be billed twice", async () => {
    const res = await PUT(putReq({ lineItems: [line("l_use"), line("l_rcp")] }), { params });
    expect(res.status).toBe(200);
    expect(txConsumableUpdateMany).not.toHaveBeenCalled();
    expect(txReceiptUpdateMany).not.toHaveBeenCalled();
  });

  it("never takes an item link or the at-cost flag from the request", async () => {
    const sent = { jobItemSourceKind: "receipt", jobItemSourceId: "rcp_other", isPassThrough: true };
    const res = await PUT(
      putReq({ lineItems: [line("l_use", sent), line("l_rcp"), line(undefined, sent)] }),
      { params },
    );
    expect(res.status).toBe(200);
    const { create, update } = lineWrites();
    // A kept line is changed in place, so its own link and flag stay as saved.
    for (const written of [...create, ...update.map((u: any) => u.data)]) {
      expect(written).not.toHaveProperty("jobItemSourceKind");
      expect(written).not.toHaveProperty("jobItemSourceId");
      expect(written).not.toHaveProperty("isPassThrough");
    }
    expect(create).toHaveLength(1);
  });
});

// Deleting a draft or cancelled invoice puts its consumables and receipts
// back to unbilled, so they aren't stuck "billed" to an invoice that's gone.
describe("DELETE /api/invoices/[id] releases its consumables and receipts", () => {
  const delReq = () => new NextRequest(`http://localhost/api/invoices/inv_1?expectedUpdatedAt=${encodeURIComponent(OPENED)}`, { method: "DELETE" });

  it("releases only items billed on this invoice, inside the locked transaction", async () => {
    const res = await DELETE(delReq(), { params });
    expect(res.status).toBe(200);
    expect(txConsumableUpdateMany).toHaveBeenCalledWith({
      where: { billedInvoiceId: "inv_1" },
      data: { billedInvoiceId: null },
    });
    expect(txReceiptUpdateMany).toHaveBeenCalledWith({
      where: { billedInvoiceId: "inv_1" },
      data: { billedInvoiceId: null },
    });
    expect(txInvoiceDelete).toHaveBeenCalled();
  });

  it("releases nothing for an issued invoice, which can't be deleted", async () => {
    p.invoice.findUnique.mockResolvedValue({ id: "inv_1", userId: "u_1", status: "SENT", invoiceNumber: "INV-0001", updatedAt: new Date(OPENED) });
    const res = await DELETE(delReq(), { params });
    expect(res.status).toBe(409);
    expect(txConsumableUpdateMany).not.toHaveBeenCalled();
    expect(txReceiptUpdateMany).not.toHaveBeenCalled();
  });

  it("another business's invoice is not found and releases nothing", async () => {
    p.invoice.findUnique.mockResolvedValue(null);
    const res = await DELETE(delReq(), { params });
    expect(res.status).toBe(404);
    expect(p.invoice.findUnique.mock.calls[0][0].where).toMatchObject({ id: "inv_1", userId: "u_1" });
    expect(txConsumableUpdateMany).not.toHaveBeenCalled();
  });
});

