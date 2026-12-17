import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/organization-credits", () => ({
  getResourceTenantOwner: vi.fn().mockResolvedValue("owner_a"),
  getOrganizationOwner: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/lib/gst/resolve-user-gst", () => ({
  resolveUserGstTreatment: vi.fn().mockResolvedValue({ currency: "AUD", xeroTaxType: "OUTPUT" }),
}));

import { raiseDepositInvoice } from "../deposit-invoice";

const estimate = (over: Record<string, unknown> = {}) => ({
  id: "est_1",
  userId: "owner_a",
  version: 2,
  status: "APPROVED",
  subtotalExGST: 2000,
  totalIncGST: 2200,
  termsType: null,
  depositPercent: null,
  netDays: null,
  termsNote: null,
  report: {
    id: "rep_1",
    title: "Job",
    propertyAddress: "1 St",
    createdAt: new Date("2026-12-01T00:00:00Z"),
    client: {
      id: "cli_1",
      userId: "owner_a",
      name: "Homeowner",
      email: "h@example.com",
      phone: null,
      address: null,
      termsType: "DEPOSIT",
      depositPercent: 50,
      netDays: 30,
      termsNote: null,
    },
  },
  ...over,
});

function db(est: unknown, existing: unknown = null) {
  return {
    invoice: {
      findUnique: vi.fn().mockResolvedValue(existing),
      create: vi.fn().mockResolvedValue({ id: "inv_dep", invoiceNumber: "RA-2026-0009" }),
    },
    estimate: { findUnique: vi.fn().mockResolvedValue(est) },
    businessPaymentSettings: { findUnique: vi.fn().mockResolvedValue(null) },
    invoiceSequence: { upsert: vi.fn().mockResolvedValue({ prefix: "RA", lastNumber: 9 }) },
    invoiceAuditLog: { create: vi.fn().mockResolvedValue({}) },
  };
}

describe("raiseDepositInvoice", () => {
  beforeEach(() => vi.clearAllMocks());

  it("raises a draft deposit from the client's own 50% terms, due when issued", async () => {
    const d = db(estimate());
    const out = await raiseDepositInvoice("est_1", "actor", d as never);
    expect(out).toEqual({ raised: true, existing: false, invoiceId: "inv_dep", invoiceNumber: "RA-2026-0009" });
    const data = d.invoice.create.mock.calls[0][0].data;
    expect(data).toMatchObject({
      status: "DRAFT",
      depositForEstimateId: "est_1",
      subtotalExGST: 100_000,
      gstAmount: 10_000,
      totalIncGST: 110_000,
      amountDue: 110_000,
      clientId: "cli_1",
    });
    expect(data.dueDate.getTime()).toBe(data.invoiceDate.getTime());
    expect(data.terms).toContain("50% deposit");
  });

  it("returns the deposit already raised instead of raising a second", async () => {
    const d = db(estimate(), { id: "inv_old", invoiceNumber: "RA-2026-0003" });
    const out = await raiseDepositInvoice("est_1", "actor", d as never);
    expect(out).toMatchObject({ raised: true, existing: true, invoiceId: "inv_old" });
    expect(d.invoice.create).not.toHaveBeenCalled();
    expect(d.invoiceSequence.upsert).not.toHaveBeenCalled();
  });

  it("raises nothing when the job's own terms override the client's deposit", async () => {
    const d = db(estimate({ termsType: "NET_DAYS", netDays: 30 }));
    const out = await raiseDepositInvoice("est_1", "actor", d as never);
    expect(out).toEqual({ raised: false, reason: "No deposit applies to this job" });
    expect(d.invoice.create).not.toHaveBeenCalled();
  });

  it("raises nothing before the client accepts", async () => {
    const d = db(estimate({ status: "SENT" }));
    const out = await raiseDepositInvoice("est_1", "actor", d as never);
    expect(out.raised).toBe(false);
    expect(d.invoice.create).not.toHaveBeenCalled();
  });

  it("never bills a client that belongs to another account", async () => {
    const e = estimate();
    (e.report.client as { userId: string }).userId = "owner_b";
    const d = db(e);
    const out = await raiseDepositInvoice("est_1", "actor", d as never);
    expect(out.raised).toBe(false);
    expect(d.invoice.create).not.toHaveBeenCalled();
  });
});
