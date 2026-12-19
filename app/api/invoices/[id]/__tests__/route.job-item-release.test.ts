import { describe, expect, it, vi, beforeEach } from "vitest";

// Gap 3 follow-up. Kept apart from route.test.ts so the row lock can be
// stubbed here (its effect is proven in the DB integration test).
vi.mock("@/lib/auth/redact-money");
import { NextRequest } from "next/server";

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/audit-log", () => ({ recordMutationAudit: vi.fn() }));
vi.mock("@/lib/invoices/lock-invoice-for-mutation", () => ({
  lockInvoiceForMutation: vi.fn().mockResolvedValue({ status: "DRAFT" }),
}));

const txInvoiceUpdate = vi.fn();
const txLineItemDeleteMany = vi.fn();
const txAuditCreate = vi.fn();
const txLineItemFindMany = vi.fn();
const txConsumableUpdateMany = vi.fn();
const txReceiptUpdateMany = vi.fn();
const txInvoiceDelete = vi.fn();

vi.mock("@/lib/prisma", () => ({
  prisma: {
    invoice: { findUnique: vi.fn() },
    $transaction: vi.fn(async (cb: any) =>
      cb({
        invoiceLineItem: { deleteMany: txLineItemDeleteMany, findMany: txLineItemFindMany },
        jobConsumableUsage: { updateMany: txConsumableUpdateMany },
        jobExpenseReceipt: { updateMany: txReceiptUpdateMany },
        invoice: { update: txInvoiceUpdate, delete: txInvoiceDelete },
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
  });
});

const putReq = (body: unknown) =>
  new NextRequest("http://localhost/api/invoices/inv_1", {
    method: "PUT",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });

const params = Promise.resolve({ id: "inv_1" });

// Gap 3 follow-up: removing a consumable or receipt line by editing the
// invoice puts that item back to unbilled; keeping it keeps it billed here.
describe("PUT /api/invoices/[id] job consumables and receipts", () => {
  beforeEach(() => {
    txInvoiceUpdate.mockImplementation(async (arg: any) => ({ id: "inv_1", ...arg.data, lineItems: [] }));
    txLineItemFindMany.mockResolvedValue([
      { jobItemSourceKind: "consumable", jobItemSourceId: "use_1" },
      { jobItemSourceKind: "receipt", jobItemSourceId: "rcp_1" },
      { jobItemSourceKind: "receipt", jobItemSourceId: "rcp_1" },
      { jobItemSourceKind: null, jobItemSourceId: null },
    ]);
  });

  it("releases an item whose lines were all removed, only from this invoice", async () => {
    const res = await PUT(
      putReq({
        lineItems: [
          { description: "Drying", quantity: 1, unitPrice: 10000 },
          { description: "Tip fee, at cost", quantity: 1, unitPrice: 5000, jobItemSourceKind: "receipt", jobItemSourceId: "rcp_1" },
        ],
      }),
      { params },
    );
    expect(res.status).toBe(200);
    expect(txConsumableUpdateMany).toHaveBeenCalledWith({
      where: { id: { in: ["use_1"] }, billedInvoiceId: "inv_1" },
      data: { billedInvoiceId: null },
    });
    expect(txReceiptUpdateMany).not.toHaveBeenCalled();
    const created = txInvoiceUpdate.mock.calls[0][0].data.lineItems.create;
    expect(created[1]).toMatchObject({ jobItemSourceKind: "receipt", jobItemSourceId: "rcp_1" });
  });

  it("keeps an item billed while one of its lines stays, so it can't be billed twice", async () => {
    await PUT(
      putReq({
        lineItems: [
          { description: "Bags", quantity: 2, unitPrice: 300, jobItemSourceKind: "consumable", jobItemSourceId: "use_1" },
          { description: "Tip fee, at cost", quantity: 1, unitPrice: 5000, jobItemSourceKind: "receipt", jobItemSourceId: "rcp_1" },
        ],
      }),
      { params },
    );
    expect(txConsumableUpdateMany).not.toHaveBeenCalled();
    expect(txReceiptUpdateMany).not.toHaveBeenCalled();
  });

  it("won't attach an item that wasn't already billed on this invoice", async () => {
    txLineItemFindMany.mockResolvedValue([]);
    await PUT(
      putReq({
        lineItems: [
          { description: "Someone else's bags", quantity: 1, unitPrice: 300, jobItemSourceKind: "consumable", jobItemSourceId: "use_other" },
        ],
      }),
      { params },
    );
    const created = txInvoiceUpdate.mock.calls[0][0].data.lineItems.create;
    expect(created[0]).toMatchObject({ jobItemSourceKind: null, jobItemSourceId: null });
    expect(txConsumableUpdateMany).not.toHaveBeenCalled();
  });

  it("reads the previous lines only for this user's invoice", async () => {
    await PUT(putReq({ lineItems: [{ description: "Drying", quantity: 1, unitPrice: 10000 }] }), { params });
    expect(txLineItemFindMany.mock.calls[0][0].where).toEqual({ invoiceId: "inv_1", invoice: { userId: "u_1" } });
  });
});

// A receipt line is billed at cost. Editing the invoice must not drop that,
// and a client can't turn an ordinary line into an at-cost one.
describe("PUT /api/invoices/[id] keeps the at-cost flag only on receipt lines", () => {
  beforeEach(() => {
    txInvoiceUpdate.mockImplementation(async (arg: any) => ({ id: "inv_1", ...arg.data, lineItems: [] }));
    txLineItemFindMany.mockResolvedValue([
      { jobItemSourceKind: "receipt", jobItemSourceId: "rcp_1" },
      { jobItemSourceKind: "consumable", jobItemSourceId: "use_1" },
    ]);
  });

  it("a kept receipt line stays at cost; other lines don't, whatever the client sends", async () => {
    await PUT(
      putReq({
        lineItems: [
          { description: "Tip fee, at cost", quantity: 1, unitPrice: 5000, jobItemSourceKind: "receipt", jobItemSourceId: "rcp_1" },
          { description: "Bags", quantity: 2, unitPrice: 300, jobItemSourceKind: "consumable", jobItemSourceId: "use_1", isPassThrough: true },
          { description: "Labour", quantity: 1, unitPrice: 9000, isPassThrough: true },
        ],
      }),
      { params },
    );
    const created = txInvoiceUpdate.mock.calls[0][0].data.lineItems.create;
    expect(created[0].isPassThrough).toBe(true);
    expect(created[1].isPassThrough).toBe(false);
    expect(created[2].isPassThrough).toBe(false);
  });

  it("a receipt link that wasn't on this invoice is not at cost", async () => {
    txLineItemFindMany.mockResolvedValue([]);
    await PUT(
      putReq({
        lineItems: [
          { description: "Smuggled", quantity: 1, unitPrice: 5000, jobItemSourceKind: "receipt", jobItemSourceId: "rcp_other", isPassThrough: true },
        ],
      }),
      { params },
    );
    const created = txInvoiceUpdate.mock.calls[0][0].data.lineItems.create;
    expect(created[0].isPassThrough).toBe(false);
  });
});

// Deleting a draft or cancelled invoice puts its consumables and receipts
// back to unbilled, so they aren't stuck "billed" to an invoice that's gone.
describe("DELETE /api/invoices/[id] releases its consumables and receipts", () => {
  const delReq = () => new NextRequest("http://localhost/api/invoices/inv_1", { method: "DELETE" });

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
    p.invoice.findUnique.mockResolvedValue({ id: "inv_1", userId: "u_1", status: "SENT", invoiceNumber: "INV-0001" });
    const res = await DELETE(delReq(), { params });
    expect(res.status).toBe(409);
    expect(txConsumableUpdateMany).not.toHaveBeenCalled();
    expect(txReceiptUpdateMany).not.toHaveBeenCalled();
  });

  it("another business's invoice is not found and releases nothing", async () => {
    p.invoice.findUnique.mockResolvedValue(null);
    const res = await DELETE(delReq(), { params });
    expect(res.status).toBe(404);
    expect(p.invoice.findUnique.mock.calls[0][0].where).toEqual({ id: "inv_1", userId: "u_1" });
    expect(txConsumableUpdateMany).not.toHaveBeenCalled();
  });
});

