import { beforeEach, describe, expect, it, vi } from "vitest";

// RA-8494: the caller here may see money; the money rule is proven in
// technician-no-money.test.ts (see lib/auth/__mocks__/redact-money.ts).
vi.mock("@/lib/auth/redact-money");
import { NextRequest } from "next/server";

// Payment terms (founder ruling 17/12/2026): stood in so each test sets them.
const loadJobTerms = vi.hoisted(() => vi.fn());
const loadDeductibleDeposit = vi.hoisted(() => vi.fn());
vi.mock("@/lib/invoices/job-billing-terms", () => ({
  loadJobTerms: (...a: unknown[]) => loadJobTerms(...a),
  loadDeductibleDeposit: (...a: unknown[]) => loadDeductibleDeposit(...a),
}));
vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
// RA-8066: whose invoices count for a job is proven on a database in
// technician-job-invoice.integration.test.ts; here the caller is a solo account.
vi.mock("@/lib/organization-credits", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/organization-credits")>()),
  getResourceTenantOwner: async (userId: string) => userId,
}));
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
vi.mock("@/lib/idempotency", () => ({
  withIdempotency: (_req: unknown, _uid: string, fn: () => Promise<unknown>) =>
    fn(),
}));
vi.mock("@prisma/client", () => ({
  // PUT /api/invoices/[id] builds its row lock with Prisma.sql.
  Prisma: { sql: () => ({}) },
  InspectionStatus: {
    SUBMITTED: "SUBMITTED",
    IN_BILLING: "IN_BILLING",
  },
  ClaimState: {
    CLOSEOUT: "CLOSEOUT",
    INVOICE_ISSUED: "INVOICE_ISSUED",
  },
}));

const {
  inspectionFindFirst,
  estimateFindFirst,
  invoiceFindFirst,
  clientFindFirst,
  $transaction,
  txInvoiceFindFirst,
  txInvoiceCreate,
  txEstimateUpdateMany,
  txSequenceUpsert,
  txAuditCreate,
  txInspectionAuditCreate,
  txInspectionUpdateMany,
  txClaimProgressUpdateMany,
  writeLifecycleTransition,
  onNextAction,
  canTransition,
  invoiceFindUnique,
  lineItemFindMany,
  txInvoiceUpdate,
  resolveCanonicalClient,
} = vi.hoisted(() => ({
  inspectionFindFirst: vi.fn(),
  estimateFindFirst: vi.fn(),
  invoiceFindFirst: vi.fn(),
  clientFindFirst: vi.fn(),
  $transaction: vi.fn(),
  txInvoiceFindFirst: vi.fn(),
  txInvoiceCreate: vi.fn(),
  txEstimateUpdateMany: vi.fn(),
  txSequenceUpsert: vi.fn(),
  txAuditCreate: vi.fn(),
  txInspectionAuditCreate: vi.fn(),
  txInspectionUpdateMany: vi.fn(),
  txClaimProgressUpdateMany: vi.fn(),
  writeLifecycleTransition: vi.fn(),
  onNextAction: vi.fn(),
  canTransition: vi.fn(),
  invoiceFindUnique: vi.fn(),
  lineItemFindMany: vi.fn(),
  txInvoiceUpdate: vi.fn(),
  resolveCanonicalClient: vi.fn(),
}));

vi.mock("@/lib/audit-log", () => ({ recordMutationAudit: vi.fn() }));
// The canonical resolver has its own lookups; null means "use the report's
// client", which is what most of these cases exercise.
vi.mock("@/lib/canonical/resolve-job-client", () => ({
  resolveCanonicalClientForInspection: (...args: unknown[]) =>
    resolveCanonicalClient(...args),
}));

vi.mock("@/lib/lifecycle/inspection-state-machine", () => ({
  canTransition: (...args: unknown[]) => canTransition(...args),
}));
vi.mock("@/lib/audit/lifecycle-event", () => ({
  writeLifecycleTransition: (...args: unknown[]) =>
    writeLifecycleTransition(...args),
}));
vi.mock("@/lib/lifecycle/subscribers/next-action", () => ({
  onNextAction: (...args: unknown[]) => onNextAction(...args),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    inspection: { findFirst: inspectionFindFirst },
    // RA-8067: the lifecycle actor role is read from the database row.
    user: {
      findUnique: vi
        .fn()
        .mockResolvedValue({ role: "USER", isJuniorTechnician: false }),
    },
    estimate: { findFirst: estimateFindFirst },
    // No frozen approval snapshot: the route falls back to the live lines.
    estimateVersion: { findUnique: vi.fn().mockResolvedValue(null) },
    invoice: { findFirst: invoiceFindFirst, findUnique: invoiceFindUnique },
    invoiceLineItem: { findMany: lineItemFindMany },
    client: { findFirst: clientFindFirst },
    invoiceSequence: { upsert: vi.fn() },
    $transaction,
  },
}));

import { getServerSession } from "next-auth";
import { GET, POST } from "../route";
import { PUT as PUT_INVOICE } from "@/app/api/invoices/[id]/route";
import { dollarsToCents, lineSubtotalCents } from "@/lib/invoices/calc";

const mockSession = getServerSession as unknown as ReturnType<typeof vi.fn>;

beforeEach(() => {
  loadJobTerms.mockResolvedValue({
    type: "NET_DAYS",
    depositPercent: null,
    netDays: 30,
    note: null,
    source: "default",
  });
  loadDeductibleDeposit.mockResolvedValue(null);
  vi.clearAllMocks();
  mockSession.mockResolvedValue({
    user: { id: "u_1", email: "tech@test.com" },
  });
  invoiceFindFirst.mockResolvedValue(null);
  lineItemFindMany.mockResolvedValue([]);
  resolveCanonicalClient.mockResolvedValue(null);
  txInvoiceFindFirst.mockResolvedValue(null);
  txEstimateUpdateMany.mockResolvedValue({ count: 1 });
  txSequenceUpsert.mockResolvedValue({ prefix: "RA", lastNumber: 1 });
  txAuditCreate.mockResolvedValue({});
  txInspectionAuditCreate.mockResolvedValue({});
  txInspectionUpdateMany.mockResolvedValue({ count: 1 });
  txClaimProgressUpdateMany.mockResolvedValue({ count: 1 });
  writeLifecycleTransition.mockResolvedValue({
    id: "transition_1",
    auditLogId: "audit_1",
  });
  onNextAction.mockResolvedValue(undefined);
  canTransition.mockReturnValue({ ok: true, softGaps: [] });
  $transaction.mockImplementation(async (cb: any) =>
    cb({
      invoiceSequence: { upsert: txSequenceUpsert },
      // RA-8273: the row lock returns the locked status row.
      $queryRaw: vi.fn().mockResolvedValue([{ status: "DRAFT" }]),
      invoiceLineItem: { findMany: lineItemFindMany },
      // Every line this invoice names is on its own estimate.
      estimateLineItem: {
        count: vi.fn(async ({ where }) => (where.estimateId ? where.id.in.length : 0)),
      },
      invoice: {
        findFirst: txInvoiceFindFirst,
        create: txInvoiceCreate,
        update: txInvoiceUpdate,
        // A generated invoice carries no discount or shipping.
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          updatedAt: new Date("2026-10-03T01:00:00.000Z"),
          discountAmount: null,
          discountPercentage: null,
          shippingAmount: null,
        }),
      },
      estimate: { updateMany: txEstimateUpdateMany },
      inspection: { updateMany: txInspectionUpdateMany },
      invoiceAuditLog: { create: txAuditCreate },
      auditLog: { create: txInspectionAuditCreate },
      claimProgress: {
        findFirst: vi.fn().mockResolvedValue({ id: "cp_1", version: 1 }),
        updateMany: txClaimProgressUpdateMany,
      },
    }),
  );
});

describe("inspection generate-invoice source link", () => {
  it("GET looks up by source inspection:{id}", async () => {
    inspectionFindFirst.mockResolvedValue({
      id: "insp_1",
      inspectionNumber: "INS-100",
      reportId: "report_1",
    });
    invoiceFindFirst.mockResolvedValue(null);

    await GET(new NextRequest("http://localhost/api/x"), {
      params: Promise.resolve({ id: "insp_1" }),
    });

    // Every branch of the lookup carries an account filter.
    expect(invoiceFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          OR: [
            {
              reportId: "report_1",
              source: "inspection:insp_1",
              userId: { in: ["u_1"] },
            },
            { userId: "u_1", source: "inspection:insp_1" },
            {
              userId: "u_1",
              source: "inspection",
              notes: { contains: "INS-100" },
            },
            { userId: "u_1", notes: { contains: "INS-100" } },
          ],
        },
      }),
    );
  });

  it("POST persists source as inspection:{id}", async () => {
    inspectionFindFirst.mockResolvedValue({
      id: "insp_1",
      status: "SUBMITTED",
      signedAt: new Date("2026-08-09T00:00:00.000Z"),
      reportId: "report_1",
      inspectionNumber: "INS-100",
      propertyAddress: "1 Test St",
      report: {
        id: "report_1",
        userId: "u_1",
        title: "Test report",
        propertyAddress: "1 Test St",
        clientId: "client_1",
        client: {
          id: "client_1",
          userId: "u_1",
          name: "Test Client",
          email: "client@test.com",
          phone: null,
          address: "1 Test St",
        },
      },
    });
    estimateFindFirst.mockResolvedValue({
      id: "estimate_1",
      version: 1,
      overheads: 0,
      profit: 0,
      contingency: 0,
      escalation: 0,
      lineItems: [
        {
          id: "estimate_line_1",
          code: null,
          category: "Water",
          description: "Extract",
          qty: 2,
          unit: "item",
          rate: 50,
          subtotal: 100,
          isPassThrough: false,
          taxType: "OUTPUT",
          xeroAccountCode: null,
        },
      ],
    });
    txInvoiceCreate.mockResolvedValue({
      id: "inv_1",
      invoiceNumber: "RA-2026-0001",
      totalIncGST: 11000,
      lineItems: [{ id: "li1" }],
    });

    const res = await POST(
      new NextRequest("http://localhost/api/x", {
        method: "POST",
      }),
      {
        params: Promise.resolve({ id: "insp_1" }),
      },
    );

    expect(res.status).toBe(201);
    expect(txInvoiceCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          source: "inspection:insp_1",
        }),
      }),
    );
    expect(txEstimateUpdateMany).toHaveBeenCalledWith({
      where: { id: "estimate_1", userId: "u_1", status: "APPROVED" },
      data: { status: "LOCKED", updatedBy: "u_1" },
    });
    expect(txInspectionAuditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        inspectionId: "insp_1",
        action: "ESTIMATE_LOCKED_FOR_INVOICE",
        entityType: "Estimate",
        entityId: "estimate_1",
        userId: "u_1",
        previousValue: "APPROVED",
        newValue: "LOCKED",
      }),
    });
  });

  it("founder ruling 17/12/2026: the due date and terms follow the job's terms, and a deposit already invoiced is deducted", async () => {
    inspectionFindFirst.mockResolvedValue({
      id: "insp_1",
      status: "SUBMITTED",
      signedAt: new Date("2026-08-09T00:00:00.000Z"),
      reportId: "report_1",
      inspectionNumber: "INS-100",
      propertyAddress: "1 Test St",
      report: {
        id: "report_1",
        userId: "u_1",
        title: "Test report",
        propertyAddress: "1 Test St",
        clientId: "client_1",
        client: {
          id: "client_1",
          userId: "u_1",
          name: "Test Client",
          email: "client@test.com",
          phone: null,
          address: "1 Test St",
        },
      },
    });
    estimateFindFirst.mockResolvedValue({
      id: "estimate_1",
      version: 1,
      overheads: 0,
      profit: 0,
      contingency: 0,
      escalation: 0,
      termsType: "DEPOSIT",
      depositPercent: 50,
      netDays: 7,
      termsNote: null,
      lineItems: [
        {
          id: "estimate_line_1",
          code: null,
          category: "Water",
          description: "Extract",
          qty: 2,
          unit: "item",
          rate: 50,
          subtotal: 100,
          isPassThrough: false,
          taxType: "OUTPUT",
          xeroAccountCode: null,
        },
      ],
    });
    loadJobTerms.mockResolvedValue({
      type: "DEPOSIT",
      depositPercent: 50,
      netDays: 7,
      note: null,
      source: "job",
    });
    loadDeductibleDeposit.mockResolvedValue({
      invoiceNumber: "RA-2026-0007",
      status: "PAID",
      subtotalExGST: 5000,
      gstAmount: 500,
      totalIncGST: 5500,
    });
    txInvoiceCreate.mockResolvedValue({
      id: "inv_1",
      invoiceNumber: "RA-2026-0008",
      totalIncGST: 5500,
      lineItems: [{ id: "li1" }, { id: "li2" }],
    });

    const before = Date.now();
    const res = await POST(
      new NextRequest("http://localhost/api/x", { method: "POST" }),
      { params: Promise.resolve({ id: "insp_1" }) },
    );
    expect(res.status).toBe(201);
    expect(loadJobTerms).toHaveBeenCalledWith(
      expect.objectContaining({ jobOwnerId: "u_1", clientId: "client_1" }),
    );
    const data = txInvoiceCreate.mock.calls[0][0].data;
    const days = Math.round(
      (data.dueDate.getTime() - data.invoiceDate.getTime()) / 86_400_000,
    );
    expect(days).toBe(7);
    expect(data.invoiceDate.getTime()).toBeGreaterThanOrEqual(before);
    expect(data.terms).toBe(
      "A 50% deposit is due on acceptance, before work starts. The balance is due 7 days from the final invoice.",
    );
    // $100 + $10 GST, less the $50 + $5 deposit.
    expect(data.subtotalExGST).toBe(5000);
    expect(data.gstAmount).toBe(500);
    expect(data.totalIncGST).toBe(5500);
    expect(data.amountDue).toBe(5500);
    const lines = data.lineItems.create;
    expect(lines[lines.length - 1]).toMatchObject({
      description: "Less deposit invoiced (RA-2026-0007)",
      subtotal: -5000,
      gstAmount: -500,
      total: -5500,
    });
  });

  it("creates the invoice from the linked client and latest approved estimate", async () => {
    inspectionFindFirst.mockResolvedValue({
      id: "insp_1",
      status: "SUBMITTED",
      signedAt: new Date("2026-08-09T00:00:00.000Z"),
      reportId: "report_1",
      inspectionNumber: "INS-100",
      propertyAddress: "1 Inspection St",
      report: {
        id: "report_1",
        userId: "u_1",
        title: "Water restoration — 1 Report St",
        propertyAddress: "1 Report St",
        clientId: "client_claim",
        client: {
          id: "client_claim",
          userId: "u_1",
          name: "Claim Client",
          email: "claim@example.com",
          phone: "0400000000",
          address: "1 Report St",
        },
      },
    });
    estimateFindFirst.mockResolvedValue({
      id: "estimate_approved",
      version: 3,
      status: "APPROVED",
      overheads: 0,
      profit: 0,
      contingency: 0,
      escalation: 0,
      lineItems: [
        {
          id: "estimate_line_1",
          code: "DRY-01",
          category: "Equipment",
          description: "LGR dehumidifier",
          qty: 2,
          unit: "day",
          rate: 187.25,
          subtotal: 374.5,
          isPassThrough: false,
          taxType: "OUTPUT",
          xeroAccountCode: "200",
        },
      ],
    });
    clientFindFirst.mockResolvedValue({
      id: "client_oldest",
      name: "Wrong Oldest Client",
      email: "oldest@example.com",
      address: "99 Wrong St",
    });
    txInvoiceCreate.mockImplementation(async ({ data }: any) => ({
      id: "inv_1",
      invoiceNumber: "RA-2026-0001",
      totalIncGST: data.totalIncGST,
      lineItems: [{ id: "li1" }],
    }));

    const res = await POST(
      new NextRequest("http://localhost/api/x", { method: "POST" }),
      { params: Promise.resolve({ id: "insp_1" }) },
    );

    expect(res.status).toBe(201);
    expect(estimateFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          reportId: "report_1",
          userId: "u_1",
          status: "APPROVED",
        },
        orderBy: { version: "desc" },
      }),
    );
    expect(clientFindFirst).not.toHaveBeenCalled();
    expect(txInvoiceCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          source: "inspection:insp_1",
          reportId: "report_1",
          estimateId: "estimate_approved",
          clientId: "client_claim",
          customerName: "Claim Client",
          customerEmail: "claim@example.com",
          customerAddress: "1 Report St",
          reportTitleSnapshot: "Water restoration — 1 Report St",
          reportAddressSnapshot: "1 Report St",
          estimateRefSnapshot: "Estimate-estimate-v3",
          clientNameSnapshot: "Claim Client",
          subtotalExGST: 37_450,
          gstAmount: 3_745,
          totalIncGST: 41_195,
          lineItems: {
            create: [
              expect.objectContaining({
                description: "LGR dehumidifier",
                quantity: 2,
                unitPrice: 18_725,
                subtotal: 37_450,
                gstRate: 10,
                gstAmount: 3_745,
                total: 41_195,
                estimateLineItemId: "estimate_line_1",
                code: "DRY-01",
                unit: "day",
              }),
            ],
          },
        }),
      }),
    );
  });

  it("does not fall back to freehand scope lines without an approved estimate", async () => {
    inspectionFindFirst.mockResolvedValue({
      id: "insp_1",
      status: "SUBMITTED",
      signedAt: new Date("2026-08-09T00:00:00.000Z"),
      reportId: "report_1",
      inspectionNumber: "INS-100",
      propertyAddress: "1 Inspection St",
      report: {
        id: "report_1",
        userId: "u_1",
        title: "Water restoration — 1 Report St",
        propertyAddress: "1 Report St",
        clientId: "client_claim",
        client: {
          id: "client_claim",
          userId: "u_1",
          name: "Claim Client",
          email: "claim@example.com",
          phone: null,
          address: "1 Report St",
        },
      },
    });
    estimateFindFirst.mockResolvedValue(null);

    const res = await POST(
      new NextRequest("http://localhost/api/x", { method: "POST" }),
      { params: Promise.resolve({ id: "insp_1" }) },
    );

    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toEqual(
      expect.objectContaining({
        error: expect.objectContaining({
          message:
            "An approved estimate with line items is required before generating an invoice.",
        }),
      }),
    );
    expect($transaction).not.toHaveBeenCalled();
  });

  it("reuses an existing inspection invoice before looking for another approved estimate", async () => {
    inspectionFindFirst.mockResolvedValue({
      id: "insp_1",
      status: "IN_BILLING",
      signedAt: new Date("2026-08-09T00:00:00.000Z"),
      reportId: "report_1",
      inspectionNumber: "INS-100",
      propertyAddress: "1 Inspection St",
      report: {
        id: "report_1",
        userId: "u_1",
        title: "Water restoration",
        propertyAddress: "1 Inspection St",
        clientId: "client_1",
        client: {
          id: "client_1",
          userId: "u_1",
          name: "Claim Client",
          email: "claim@example.com",
          phone: null,
          address: "1 Inspection St",
        },
      },
    });
    invoiceFindFirst.mockResolvedValue({
      id: "inv_existing",
      invoiceNumber: "RA-2026-0042",
      totalIncGST: 16_000,
      lineItems: [{ id: "invoice_line_existing" }],
    });

    const res = await POST(
      new NextRequest("http://localhost/api/x", { method: "POST" }),
      { params: Promise.resolve({ id: "insp_1" }) },
    );

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      invoiceId: "inv_existing",
      invoiceNumber: "RA-2026-0042",
      totalIncGST: 16_000,
      lineItemCount: 1,
      reused: true,
    });
    expect(invoiceFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          userId: { in: ["u_1"] },
          reportId: "report_1",
          estimateId: { not: null },
          source: "inspection:insp_1",
        },
      }),
    );
    expect(estimateFindFirst).not.toHaveBeenCalled();
    expect($transaction).not.toHaveBeenCalled();
  });

  it("zero-rates EXEMPT lines while retaining GST on taxable lines", async () => {
    inspectionFindFirst.mockResolvedValue({
      id: "insp_1",
      status: "SUBMITTED",
      signedAt: new Date("2026-08-09T00:00:00.000Z"),
      reportId: "report_1",
      inspectionNumber: "INS-100",
      propertyAddress: "1 Inspection St",
      report: {
        id: "report_1",
        userId: "u_1",
        title: "Water restoration",
        propertyAddress: "1 Inspection St",
        clientId: "client_1",
        client: {
          id: "client_1",
          userId: "u_1",
          name: "Claim Client",
          email: "claim@example.com",
          phone: null,
          address: "1 Inspection St",
        },
      },
    });
    estimateFindFirst.mockResolvedValue({
      id: "estimate_mixed_tax",
      version: 2,
      overheads: 0,
      profit: 0,
      contingency: 0,
      escalation: 0,
      totalIncGST: 160,
      lineItems: [
        {
          id: "line_taxable",
          code: null,
          category: "Labour",
          description: "Taxable labour",
          qty: 1,
          unit: "item",
          rate: 100,
          subtotal: 100,
          isPassThrough: false,
          taxType: "OUTPUT",
          xeroAccountCode: null,
        },
        {
          id: "line_exempt",
          code: null,
          category: "Disbursement",
          description: "GST-exempt fee",
          qty: 1,
          unit: "item",
          rate: 50,
          subtotal: 50,
          isPassThrough: true,
          taxType: "EXEMPT",
          xeroAccountCode: null,
        },
      ],
    });
    txInvoiceCreate.mockImplementation(async ({ data }: any) => ({
      id: "inv_1",
      invoiceNumber: "RA-2026-0001",
      totalIncGST: data.totalIncGST,
      lineItems: [{ id: "li1" }, { id: "li2" }],
    }));

    const res = await POST(
      new NextRequest("http://localhost/api/x", { method: "POST" }),
      { params: Promise.resolve({ id: "insp_1" }) },
    );

    expect(res.status).toBe(201);
    const data = txInvoiceCreate.mock.calls[0][0].data;
    expect(data.subtotalExGST).toBe(15_000);
    expect(data.gstAmount).toBe(1_000);
    expect(data.totalIncGST).toBe(16_000);
    expect(data.adjustmentAmount).toBe(0);
    expect(data.lineItems.create).toEqual([
      expect.objectContaining({
        estimateLineItemId: "line_taxable",
        gstRate: 10,
        gstAmount: 1_000,
        total: 11_000,
      }),
      expect.objectContaining({
        estimateLineItemId: "line_exempt",
        gstRate: 0,
        gstAmount: 0,
        total: 5_000,
        taxType: "EXEMPT",
      }),
    ]);
  });

  // RA-7650: the gap between the approved total and the lines is a visible
  // line, so the printed invoice adds up.
  it.each([
    ["rounded up to the nearest $5", 125, 205, 186, 19, "OUTPUT"],
    ["rounded down to the nearest $5", 120, -295, -268, -27, "OUTPUT"],
    ["saved short of its own lines", 55, -6_795, -6_177, -618, "OUTPUT"],
    ["exactly the lines plus GST", 122.95, 0, 0, 0, "OUTPUT"],
    ["rounded up on a GST-free job", 115, 323, 323, 0, "EXEMPTOUTPUT"],
  ])("RA-7650: an approved total %s adds up on the invoice", async (
    _case,
    approvedTotal,
    difference,
    lineExGst,
    lineGst,
    taxType,
  ) => {
    inspectionFindFirst.mockResolvedValue({
      id: "insp_1",
      status: "SUBMITTED",
      signedAt: new Date("2026-08-09T00:00:00.000Z"),
      reportId: "report_1",
      inspectionNumber: "INS-100",
      propertyAddress: "1 Inspection St",
      report: {
        id: "report_1",
        userId: "u_1",
        title: "Water restoration",
        propertyAddress: "1 Inspection St",
        clientId: "client_1",
        client: {
          id: "client_1",
          userId: "u_1",
          name: "Claim Client",
          email: "claim@example.com",
          phone: null,
          address: "1 Inspection St",
        },
      },
    });
    estimateFindFirst.mockResolvedValue({
      id: "estimate_rounded",
      version: 4,
      overheads: 0,
      profit: 0,
      contingency: 0,
      escalation: 0,
      totalIncGST: approvedTotal,
      lineItems: [
        {
          id: "line_rounded",
          code: null,
          category: "Labour",
          description: "Approved restoration work",
          qty: 1,
          unit: "item",
          rate: 111.77,
          subtotal: 111.77,
          isPassThrough: false,
          taxType,
          xeroAccountCode: null,
        },
      ],
    });
    txInvoiceCreate.mockImplementation(async ({ data }: any) => ({
      id: "inv_rounded",
      invoiceNumber: "RA-2026-0001",
      totalIncGST: data.totalIncGST,
      lineItems: [{ id: "li1" }],
    }));

    const res = await POST(
      new NextRequest("http://localhost/api/x", { method: "POST" }),
      { params: Promise.resolve({ id: "insp_1" }) },
    );

    expect(res.status).toBe(201);
    const data = txInvoiceCreate.mock.calls[0][0].data;
    const lines = data.lineItems.create;
    const rounding = lines.filter((l: any) => l.category === "Rounding");
    if (difference === 0) {
      expect(rounding).toEqual([]);
    } else {
      expect(rounding).toEqual([
        expect.objectContaining({
          description: "Rounding",
          quantity: 1,
          unitPrice: lineExGst,
          subtotal: lineExGst,
          gstRate: taxType === "OUTPUT" ? 10 : 0,
          gstAmount: lineGst,
          total: difference,
        }),
      ]);
    }
    const sum = (key: string) =>
      lines.reduce((s: number, l: any) => s + l[key], 0);
    expect(data.subtotalExGST).toBe(sum("subtotal"));
    expect(data.gstAmount).toBe(sum("gstAmount"));
    expect(data.totalIncGST).toBe(data.subtotalExGST + data.gstAmount);
    expect(data.totalIncGST).toBe(Math.round(approvedTotal * 100));
    expect(data.amountDue).toBe(data.totalIncGST);
    expect(data.adjustmentAmount).toBe(0);
    expect(data.adjustmentNote).toBeNull();
  });

  it("RA-7705: a stored float subtotal 0.69 x 22.5 = 15.524999999999999 invoices the $15.52 the estimate displayed", async () => {
    inspectionFindFirst.mockResolvedValue({
      id: "insp_1",
      status: "SUBMITTED",
      signedAt: new Date("2026-08-09T00:00:00.000Z"),
      reportId: "report_1",
      inspectionNumber: "INS-100",
      propertyAddress: "1 Inspection St",
      report: {
        id: "report_1",
        userId: "u_1",
        title: "Water restoration",
        propertyAddress: "1 Inspection St",
        clientId: "client_1",
        client: {
          id: "client_1",
          userId: "u_1",
          name: "Claim Client",
          email: "claim@example.com",
          phone: null,
          address: "1 Inspection St",
        },
      },
    });
    estimateFindFirst.mockResolvedValue({
      id: "estimate_float",
      version: 1,
      overheads: 0,
      profit: 0,
      contingency: 0,
      escalation: 0,
      totalIncGST: null,
      lineItems: [
        {
          id: "line_float",
          code: null,
          category: "Labour",
          description: "Labour",
          qty: 0.69,
          unit: "hr",
          rate: 22.5,
          // As the estimates route stores it: item.qty * item.rate.
          subtotal: 0.69 * 22.5,
          isPassThrough: false,
          taxType: "OUTPUT",
          xeroAccountCode: null,
        },
      ],
    });
    txInvoiceCreate.mockImplementation(async ({ data }: any) => ({
      id: "inv_float",
      invoiceNumber: "RA-2026-0001",
      totalIncGST: data.totalIncGST,
      lineItems: [{ id: "li1" }],
    }));

    const res = await POST(
      new NextRequest("http://localhost/api/x", { method: "POST" }),
      { params: Promise.resolve({ id: "insp_1" }) },
    );

    expect(res.status).toBe(201);
    const data = txInvoiceCreate.mock.calls[0][0].data;
    expect(data.lineItems.create[0]).toMatchObject({
      quantity: 1,
      unitPrice: 1_552,
      subtotal: 1_552,
      gstAmount: 155,
      total: 1_707,
    });
    expect(data.subtotalExGST).toBe(1_552);
    expect(data.totalIncGST).toBe(1_707);
  });

  // RA-7705: generate an invoice from one approved estimate line.
  async function generateFromEstimateLine(line: {
    description: string;
    qty: number;
    unit: string;
    rate: number;
    subtotal: number | null;
  }, approvedTotal: number | null = null, extraLines: object[] = []) {
    inspectionFindFirst.mockResolvedValue({
      id: "insp_1",
      status: "SUBMITTED",
      signedAt: new Date("2026-08-09T00:00:00.000Z"),
      reportId: "report_1",
      inspectionNumber: "INS-100",
      propertyAddress: "1 Inspection St",
      report: {
        id: "report_1",
        userId: "u_1",
        title: "Water restoration",
        propertyAddress: "1 Inspection St",
        clientId: "client_1",
        client: {
          id: "client_1",
          userId: "u_1",
          name: "Claim Client",
          email: "claim@example.com",
          phone: null,
          address: "1 Inspection St",
        },
      },
    });
    estimateFindFirst.mockResolvedValue({
      id: "estimate_line",
      version: 1,
      overheads: 0,
      profit: 0,
      contingency: 0,
      escalation: 0,
      totalIncGST: approvedTotal,
      lineItems: [
        {
          id: "line_1",
          code: null,
          category: "Equipment",
          isPassThrough: false,
          taxType: "OUTPUT",
          xeroAccountCode: null,
          ...line,
        },
        ...extraLines,
      ],
    });
    txInvoiceCreate.mockImplementation(async ({ data }: any) => ({
      id: "inv_line",
      invoiceNumber: "RA-2026-0001",
      totalIncGST: data.totalIncGST,
      lineItems: [{ id: "li1" }],
    }));

    const res = await POST(
      new NextRequest("http://localhost/api/x", { method: "POST" }),
      { params: Promise.resolve({ id: "insp_1" }) },
    );
    expect(res.status).toBe(201);
    return txInvoiceCreate.mock.calls[0][0].data;
  }

  // RA-7705: save the generated invoice unchanged through PUT
  // /api/invoices/[id], exactly as the edit page sends it (unit price loaded
  // as dollars, sent back through dollarsToCents).
  async function resaveUnchanged(created: any) {
    invoiceFindUnique.mockResolvedValue({
      id: "inv_line",
      userId: "u_1",
      status: "DRAFT",
      currency: "AUD",
      invoiceNumber: created.invoiceNumber,
      estimateId: created.estimateId,
      subtotalExGST: created.subtotalExGST,
    });
    lineItemFindMany.mockImplementation(async ({ where }: any) =>
      created.lineItems.create
        .map((li: any, i: number) => ({ id: `line_${i}`, ...li }))
        .filter((li: any) => !where.category || [where.category.in ?? where.category].flat().includes(li.category)),
    );
    txInvoiceUpdate.mockImplementation(async (arg: any) => ({
      id: "inv_line",
      ...arg.data,
      lineItems: [],
    }));
    const res = await PUT_INVOICE(
      new NextRequest("http://localhost/api/invoices/inv_line", {
        method: "PUT",
        body: JSON.stringify({
          expectedUpdatedAt: "2026-10-03T01:00:00.000Z",
          lineItems: created.lineItems.create.map((li: any, i: number) => ({
            id: `line_${i}`,
            description: li.description,
            category: li.category,
            quantity: li.quantity,
            unitPrice: dollarsToCents(li.unitPrice / 100),
            gstRate: li.gstRate,
            estimateLineItemId: li.estimateLineItemId,
          })),
        }),
        headers: { "content-type": "application/json" },
      }),
      { params: Promise.resolve({ id: "inv_line" }) },
    );
    expect(res.status).toBe(200);
    return txInvoiceUpdate.mock.calls[0][0].data;
  }

  const expectLinesConsistent = (lines: any[]) => {
    for (const li of lines) {
      expect(lineSubtotalCents(li.quantity, li.unitPrice)).toBe(li.subtotal);
    }
  };

  const weeklyLine = {
    description: "Air movers, 2 weeks",
    qty: 10,
    unit: "day",
    rate: 25,
    // Weekly pricing: 2 x $112.505, not 10 x $25.
    subtotal: 225.01,
  };
  const subCentRateLine = {
    description: "Labour",
    qty: 50,
    unit: "hr",
    rate: 65.005,
    // As the estimates route stores it: 50 * 65.005 === 3250.25 in float.
    subtotal: 50 * 65.005,
  };
  const floatNoiseLine = {
    description: "Labour",
    qty: 0.69,
    unit: "hr",
    rate: 22.5,
    subtotal: 0.69 * 22.5,
  };
  const explicitSubtotalLine = {
    description: "Moisture mapping",
    qty: 1,
    unit: "item",
    rate: 65,
    // Supplied explicitly; the estimates route persists it as given.
    subtotal: 65.00499999999998,
  };
  const matchingLine = {
    description: "Labour",
    qty: 2,
    unit: "hr",
    rate: 22.5,
    subtotal: 2 * 22.5,
  };

  it("RA-7705 case A: a weekly-priced line invoices the approved $225.01 as one unit, so qty x unit price equals the subtotal", async () => {
    const data = await generateFromEstimateLine(weeklyLine);

    expect(data.lineItems.create[0]).toMatchObject({
      description: "Air movers, 2 weeks (10 day x $25)",
      quantity: 1,
      unit: "item",
      unitPrice: 22_501,
      subtotal: 22_501,
      gstAmount: 2_250,
      total: 24_751,
    });
    expectLinesConsistent(data.lineItems.create);
    expect(data.subtotalExGST).toBe(22_501);
    expect(data.totalIncGST).toBe(24_751);
  });

  it("RA-7705 case B: a $65.005 rate does not reprice the approved $3,250.25 to $3,250.50", async () => {
    // Guard the premise: float equality cannot tell this line apart from a
    // plain qty x rate line.
    expect(subCentRateLine.subtotal).toBe(3250.25);

    const data = await generateFromEstimateLine(subCentRateLine);

    expect(data.lineItems.create[0]).toMatchObject({
      description: "Labour (50 hr x $65.005)",
      quantity: 1,
      unitPrice: 325_025,
      subtotal: 325_025,
      gstAmount: 32_503,
      total: 357_528,
    });
    expectLinesConsistent(data.lineItems.create);
    expect(data.subtotalExGST).toBe(325_025);
    expect(data.totalIncGST).toBe(357_528);
  });

  it("RA-7705: a float-noise subtotal invoices the $15.52 the estimate displayed, as one unit, since 0.69 x 2250c is 1553c", async () => {
    expect((0.69 * 22.5).toFixed(2)).toBe("15.52");

    const data = await generateFromEstimateLine(floatNoiseLine);

    expect(data.lineItems.create[0]).toMatchObject({
      description: "Labour (0.69 hr x $22.5)",
      quantity: 1,
      unitPrice: 1_552,
      subtotal: 1_552,
    });
    expectLinesConsistent(data.lineItems.create);
  });

  it("RA-7705: an explicitly supplied subtotal of 65.00499999999998 invoices the $65.00 the estimate displayed, not 6501c", async () => {
    expect((65.00499999999998).toFixed(2)).toBe("65.00");

    const data = await generateFromEstimateLine(explicitSubtotalLine);

    expect(data.lineItems.create[0]).toMatchObject({
      quantity: 1,
      unitPrice: 6_500,
      subtotal: 6_500,
      gstAmount: 650,
      total: 7_150,
    });
    expectLinesConsistent(data.lineItems.create);
    expect(data.subtotalExGST).toBe(6_500);
  });

  it("RA-7705: a line whose qty x whole-cent rate equals the displayed subtotal keeps its qty and rate", async () => {
    const data = await generateFromEstimateLine(matchingLine);

    expect(data.lineItems.create[0]).toMatchObject({
      description: "Labour",
      quantity: 2,
      unit: "hr",
      unitPrice: 2_250,
      subtotal: 4_500,
    });
  });

  it.each([
    ["null", null],
    ["0", 0],
  ])(
    "RA-7705: a %s subtotal invoices qty x rate as the estimate engine displays it",
    async (_name, subtotal) => {
      const data = await generateFromEstimateLine({
        description: "Dehumidifier",
        qty: 3,
        unit: "day",
        rate: 19.99,
        subtotal,
      });

      expect(data.lineItems.create[0]).toMatchObject({
        description: "Dehumidifier",
        quantity: 3,
        unitPrice: 1_999,
        subtotal: 5_997,
      });
    },
  );

  it.each([
    ["weekly pricing", weeklyLine],
    ["sub-cent rate", subCentRateLine],
    ["float-noise subtotal", floatNoiseLine],
    ["explicit sub-cent subtotal", explicitSubtotalLine],
    ["matching line", matchingLine],
  ])(
    "RA-7705: an unchanged re-save through PUT /api/invoices/[id] keeps every line and total (%s)",
    async (_name, line) => {
      const created = await generateFromEstimateLine(line);
      const saved = await resaveUnchanged(created);

      expect(saved.subtotalExGST).toBe(created.subtotalExGST);
      expect(saved.gstAmount).toBe(created.gstAmount);
      expect(saved.totalIncGST).toBe(created.totalIncGST);
      expect(
        saved.lineItems.update.map(({ data: li }: any) => [li.subtotal, li.gstAmount, li.total]),
      ).toEqual(
        created.lineItems.create.map((li: any) => [li.subtotal, li.gstAmount, li.total]),
      );
    },
  );

  // RA-7650: the rounding line must obey the invoice's own line rule, or saving
  // the draft unchanged moves the total away from what was approved.
  it("RA-7650: every cent of difference survives an unchanged re-save", async () => {
    const line = { description: "Work", qty: 1, unit: "item", rate: 111.77, subtotal: 111.77 };
    const linesTotal = 12_295;
    const moved: string[] = [];
    for (let difference = -66; difference <= 66; difference++) {
      txInvoiceCreate.mockClear();
      txInvoiceUpdate.mockClear();
      const approved = linesTotal + difference;
      const created = await generateFromEstimateLine(line, approved / 100);
      const saved = await resaveUnchanged(created);
      if (
        created.totalIncGST !== approved ||
        saved.totalIncGST !== approved ||
        saved.gstAmount !== created.gstAmount
      ) {
        moved.push(`${difference}: ${created.totalIncGST} -> ${saved.totalIncGST}`);
      }
    }
    expect(moved).toEqual([]);
  });

  // A 1c taxable line has 0c GST. The job is still taxable.
  it("RA-7650: a job with taxable lines stays taxable when their GST rounds to nothing", async () => {
    const created = await generateFromEstimateLine(
      { description: "Sundry", qty: 1, unit: "item", rate: 0.01, subtotal: 0.01 },
      100,
      [
        {
          id: "line_2",
          code: null,
          category: "Fees",
          description: "Council fee",
          qty: 1,
          unit: "item",
          rate: 101.98,
          subtotal: 101.98,
          isPassThrough: false,
          taxType: "EXEMPT",
          xeroAccountCode: null,
        },
      ],
    );
    expect(
      created.lineItems.create.filter((l: any) => l.category === "Rounding"),
    ).toEqual([
      expect.objectContaining({ gstRate: 10, subtotal: -181, gstAmount: -18, total: -199 }),
    ]);
    expect(created.totalIncGST).toBe(10_000);
  });

  it("rejects a report client outside the inspection tenant", async () => {
    inspectionFindFirst.mockResolvedValue({
      id: "insp_1",
      status: "SUBMITTED",
      signedAt: new Date("2026-08-09T00:00:00.000Z"),
      reportId: "report_1",
      inspectionNumber: "INS-100",
      propertyAddress: "1 Inspection St",
      report: {
        id: "report_1",
        userId: "u_1",
        title: "Water restoration — 1 Report St",
        propertyAddress: "1 Report St",
        clientId: "client_foreign",
        client: {
          id: "client_foreign",
          userId: "u_2",
          name: "Foreign Client",
          email: "foreign@example.com",
          phone: null,
          address: "2 Foreign St",
        },
      },
    });

    const res = await POST(
      new NextRequest("http://localhost/api/x", { method: "POST" }),
      { params: Promise.resolve({ id: "insp_1" }) },
    );

    expect(res.status).toBe(409);
    expect(estimateFindFirst).not.toHaveBeenCalled();
    expect($transaction).not.toHaveBeenCalled();
  });
});
