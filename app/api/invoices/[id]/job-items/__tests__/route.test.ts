/**
 * Gap 3: adding a job's consumables and receipts to a draft invoice. An
 * in-memory store honours the owner, job and "still unbilled" conditions the
 * way the row lock and Prisma filters do.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/auth/redact-money");
vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/invoices/checkout-session", () => ({ closeStaleCheckouts: vi.fn() }));
vi.mock("@/lib/idempotency", () => ({
  withIdempotency: async (req: NextRequest, _s: string, h: (raw: string) => Promise<Response>) =>
    h(await req.text()),
}));
vi.mock("@/lib/auth/assert-tenancy", () => ({
  assertFinancialWriter: vi.fn(async () => ({ ok: true, data: { id: "u_1", role: "ADMIN" } })),
  assertInspectionReadable: vi.fn(async (_s: unknown, id: string) =>
    id === "job_a" || id === "job_c"
      ? { ok: true, data: { id, userId: "u_1", workspaceId: null } }
      : { ok: false, status: 404, reason: "Inspection not found" },
  ),
}));

type Row = Record<string, any>;
const db = vi.hoisted(() => ({
  invoices: new Map<string, Row>(),
  lines: [] as Row[],
  usages: [] as Row[],
  receipts: [] as Row[],
  inspections: new Map<string, Row>(),
}));

vi.mock("@/lib/invoices/lock-invoice-for-mutation", () => {
  class InvoiceNotMutableError extends Error {
    constructor(readonly mutation: string, readonly status: string | null) {
      super("not mutable");
    }
  }
  return {
    InvoiceNotMutableError,
    lockInvoiceForMutation: async (_tx: unknown, a: { id: string; userId: string }) => {
      const row = db.invoices.get(a.id);
      if (!row || row.userId !== a.userId) throw new InvoiceNotMutableError("edit", null);
      if (row.status !== "DRAFT") throw new InvoiceNotMutableError("edit", row.status);
      return { status: row.status };
    },
  };
});

const pick = (rows: Row[], where: any) =>
  rows.filter(
    (r) =>
      where.id.in.includes(r.id) &&
      r.inspectionId === where.inspectionId &&
      r.billedInvoiceId === where.billedInvoiceId,
  );

vi.mock("@/lib/prisma", () => {
  const rowsTable = (get: () => Row[]) => ({
    findMany: vi.fn(async ({ where }: any) => pick(get(), where)),
    updateMany: vi.fn(async ({ where, data }: any) => {
      const hit = pick(get(), where);
      hit.forEach((r) => Object.assign(r, data));
      return { count: hit.length };
    }),
  });
  const tx = {
    invoice: {
      findFirst: vi.fn(async ({ where }: any) => {
        const r = db.invoices.get(where.id);
        if (!r || r.userId !== where.userId) return null;
        return { ...r, lineItems: db.lines.filter((l) => l.invoiceId === r.id) };
      }),
      update: vi.fn(async ({ where, data }: any) => Object.assign(db.invoices.get(where.id)!, data)),
    },
    inspection: { findFirst: vi.fn(async ({ where }: any) => db.inspections.get(where.id) ?? null) },
    jobConsumableUsage: rowsTable(() => db.usages),
    jobExpenseReceipt: rowsTable(() => db.receipts),
    invoiceLineItem: { createMany: vi.fn(async ({ data }: any) => db.lines.push(...data)) },
    invoiceAuditLog: { create: vi.fn(async () => ({})) },
  };
  return { prisma: { $transaction: async (cb: (t: typeof tx) => unknown) => cb(tx) } };
});

import { getServerSession } from "next-auth";
import { POST } from "../route";

const session = getServerSession as unknown as ReturnType<typeof vi.fn>;
const post = (body: unknown, id = "inv_1") =>
  POST(
    new NextRequest(`http://localhost/api/invoices/${id}/job-items`, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    }),
    { params: Promise.resolve({ id }) },
  );

beforeEach(() => {
  session.mockResolvedValue({ user: { id: "u_1" } });
  db.invoices.clear();
  db.inspections.clear();
  db.invoices.set("inv_1", {
    id: "inv_1", userId: "u_1", status: "DRAFT", invoiceNumber: "RA-1", currency: "AUD", reportId: "rep_a",
    amountPaid: 0, discountAmount: 0, discountPercentage: null, shippingAmount: 0,
  });
  db.invoices.set("inv_other", { ...db.invoices.get("inv_1"), id: "inv_other", userId: "u_2" });
  db.inspections.set("job_a", { reportId: "rep_a" });
  db.inspections.set("job_c", { reportId: "rep_c" });
  db.lines = [{ invoiceId: "inv_1", quantity: 1, unitPrice: 100_000, gstRate: 10, sortOrder: 0 }];
  db.usages = [
    { id: "u1", inspectionId: "job_a", name: "Bin bags", quantity: 2, unitRateCents: 1250, billedInvoiceId: null },
    { id: "u_c", inspectionId: "job_c", name: "Bin bags", quantity: 1, unitRateCents: 1250, billedInvoiceId: null },
  ];
  db.receipts = [
    { id: "r1", inspectionId: "job_a", description: "Tip", supplier: null, amountCents: 5500, gstIncluded: true, billedInvoiceId: null },
  ];
});

describe("POST /api/invoices/[id]/job-items", () => {
  it("adds the chosen items, marks them billed and updates the totals", async () => {
    const res = await post({ inspectionId: "job_a", usageIds: ["u1"], receiptIds: ["r1"] });
    expect(res.status).toBe(201);
    const { data } = await res.json();
    // $1,100 existing + $27.50 bags + $55 receipt at cost.
    expect(data.totalIncGST).toBe(110_000 + 2750 + 5500);
    expect(db.usages[0].billedInvoiceId).toBe("inv_1");
    expect(db.receipts[0].billedInvoiceId).toBe("inv_1");
    // Each line remembers the item it bills, so an edit that removes it releases it.
    expect(db.lines.find((l) => l.description === "Bin bags")).toMatchObject({ jobItemSourceKind: "consumable", jobItemSourceId: "u1" });
    expect(db.lines.filter((l) => l.jobItemSourceId === "r1").every((l) => l.jobItemSourceKind === "receipt")).toBe(true);
  });

  it("cannot bill the same item twice", async () => {
    expect((await post({ inspectionId: "job_a", usageIds: ["u1"] })).status).toBe(201);
    expect((await post({ inspectionId: "job_a", usageIds: ["u1"] })).status).toBe(409);
    expect(db.lines.filter((l) => l.description === "Bin bags")).toHaveLength(1);
  });

  it("refuses another owner's invoice", async () => {
    const res = await post({ inspectionId: "job_a", usageIds: ["u1"] }, "inv_other");
    expect(res.status).toBe(404);
    expect(db.usages[0].billedInvoiceId).toBeNull();
  });

  it("refuses an item from a different job than the one named", async () => {
    const res = await post({ inspectionId: "job_a", usageIds: ["u_c"] });
    expect(res.status).toBe(409);
    expect(db.usages[1].billedInvoiceId).toBeNull();
  });

  it("refuses to put one job's items on another job's invoice", async () => {
    const res = await post({ inspectionId: "job_c", usageIds: ["u_c"] });
    expect(res.status).toBe(409);
    expect(db.usages[1].billedInvoiceId).toBeNull();
  });

  it("refuses a sent invoice", async () => {
    db.invoices.get("inv_1")!.status = "SENT";
    expect((await post({ inspectionId: "job_a", usageIds: ["u1"] })).status).toBe(409);
  });
});
