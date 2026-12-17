/**
 * SP-A Task 7 — POST /api/inspections/[id]/close tests.
 *
 * Verifies auth, tenancy, precondition gating, atomic CAS, transition write,
 * and the SP-E fire-and-forget contract.
 */
import { describe, expect, it, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";

const canSeeMoney = vi.fn();
vi.mock("@/lib/auth/redact-money", () => ({
  canSeeMoney: (...args: unknown[]) => canSeeMoney(...args),
}));
const getServerSession = vi.fn();
const assertInspectionTenancy = vi.fn();
const resolveInspectionWrite = vi.fn();
const exportClosedJobToBYOKStorage = vi.fn();
const writeLifecycleTransition = vi.fn();
const loadTransitionContext = vi.fn();
const inspectionUpdateMany = vi.fn();
const inspectionUpdate = vi.fn();
const claimProgressUpdateMany = vi.fn();
const userFindUnique = vi.fn();
const prismaTransaction = vi.fn();
const closeReadinessChecks = vi.fn();
const claimProgressFindFirst = vi.fn();
const inspectionFindFirst = vi.fn();
const queryRaw = vi.fn();
const assertReportTenancy = vi.fn();
const invoiceFindMany = vi.fn();
const paymentFindFirst = vi.fn();

vi.mock("next-auth", () => ({
  getServerSession: (...a: unknown[]) => getServerSession(...a),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/auth/assert-tenancy", () => ({
  assertReportTenancy: (...a: unknown[]) => assertReportTenancy(...a),
  assertInspectionTenancy: (...a: unknown[]) => assertInspectionTenancy(...a),
  resolveInspectionWrite: (...a: unknown[]) => resolveInspectionWrite(...a),
}));
vi.mock("@/lib/queue/exportClosedJobToBYOKStorage", () => ({
  exportClosedJobToBYOKStorage: (...a: unknown[]) =>
    exportClosedJobToBYOKStorage(...a),
}));
vi.mock("@/lib/progress/guards/close-readiness", () => ({
  closeReadinessChecks: (...a: unknown[]) => closeReadinessChecks(...a),
}));
vi.mock("@/lib/audit/lifecycle-event", () => ({
  writeLifecycleTransition: (...a: unknown[]) => writeLifecycleTransition(...a),
}));
vi.mock("@/lib/lifecycle/load-context", () => ({
  loadTransitionContext: (...a: unknown[]) => loadTransitionContext(...a),
}));
// Whose invoices count for the job; proven on a database in
// generate-invoice/__tests__/technician-job-invoice.integration.test.ts.
vi.mock("@/lib/lifecycle/inspection-invoice", () => ({
  jobInvoiceOwnerIds: async () => ["u_1"],
}));
vi.mock("@/lib/idempotency", () => ({
  withIdempotency: async (
    _req: unknown,
    _scope: string,
    handler: (body: string) => Promise<Response>,
  ) => {
    const req = _req as { text: () => Promise<string> };
    const body = await req.text();
    return handler(body);
  },
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: {
      findUnique: (...a: unknown[]) => userFindUnique(...a),
    },
    $transaction: (...args: unknown[]) => prismaTransaction(...args),
    inspection: {
      findFirst: (...a: unknown[]) => inspectionFindFirst(...a),
      update: (...a: unknown[]) => inspectionUpdate(...a),
    },
  },
}));

import { POST } from "../route";

beforeEach(() => {
  canSeeMoney.mockReset().mockResolvedValue(true);
  assertReportTenancy.mockReset().mockResolvedValue({ ok: true });
  getServerSession.mockReset();
  assertInspectionTenancy.mockReset();
  resolveInspectionWrite.mockReset();
  exportClosedJobToBYOKStorage.mockReset();
  writeLifecycleTransition.mockReset();
  loadTransitionContext.mockReset();
  inspectionUpdateMany.mockReset();
  inspectionUpdate.mockReset();
  claimProgressUpdateMany.mockReset();
  userFindUnique.mockReset();
  prismaTransaction.mockReset();
  closeReadinessChecks.mockReset();
  claimProgressFindFirst.mockReset();
  inspectionFindFirst.mockReset();
  invoiceFindMany.mockReset();
  paymentFindFirst.mockReset().mockResolvedValue(null);
  invoiceFindMany.mockResolvedValue([
    { id: "inv_1", invoiceNumber: "RA-1", status: "PAID", subtotalExGST: 1000, gstAmount: 100, totalIncGST: 1100, amountDue: 0 },
  ]);

  // Default: transaction runs the callback with a tx mock that mirrors
  // the writes a real Prisma client would do.
  prismaTransaction.mockImplementation(async (fn) =>
    fn({
      $queryRaw: queryRaw,
      inspection: {
        updateMany: inspectionUpdateMany,
      },
      claimProgress: {
        findFirst: claimProgressFindFirst,
        updateMany: claimProgressUpdateMany,
      },
      invoice: { findMany: invoiceFindMany },
      invoicePayment: { findFirst: paymentFindFirst },
    }),
  );
  claimProgressFindFirst.mockResolvedValue({
    id: "cp_1",
    version: 1,
    reportId: "rep_1",
    currentState: "INVOICE_PAID",
  });
  inspectionFindFirst.mockResolvedValue({ userId: "owner", workspaceId: "ws_1", createdAt: new Date(), reportId: "rep_1" });
  queryRaw.mockReset().mockResolvedValue([{ reportId: "rep_1" }]);
  closeReadinessChecks.mockResolvedValue({ passed: true, snapshot: { openWhs: 0 } });
  inspectionUpdateMany.mockResolvedValue({ count: 1 });
  claimProgressUpdateMany.mockResolvedValue({ count: 1 });
  resolveInspectionWrite.mockResolvedValue({
    ok: true,
    data: {
      inspectionWhere: { id: "ins_1" },
      inspectionManyWhere: { id: "ins_1" },
      childInspectionFilter: undefined,
    },
  });
  writeLifecycleTransition.mockResolvedValue({
    id: "trans_1",
    auditLogId: "audit_1",
  });
  exportClosedJobToBYOKStorage.mockResolvedValue({
    storageKey: "closures/org_1/ins_1/job-package.zip",
    byteSize: 123,
    mirrorJobId: "mj_1",
  });
  userFindUnique.mockResolvedValue({ role: "MANAGER" });
  loadTransitionContext.mockResolvedValue({
    invoiceStatus: "PAID",
    invoiceHasUnreconciledPayment: false,
    reportStatus: "COMPLETED",
    reportDeliveredAt: new Date("2026-08-09T03:00:00.000Z"),
    handoverCompletedAt: new Date("2026-08-09T04:00:00.000Z"),
  });
});

function makeReq(body: unknown = { closeSummary: "summary" }): NextRequest {
  return new NextRequest("http://localhost/api/inspections/ins_1/close", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
}

const routeParams = { params: Promise.resolve({ id: "ins_1" }) };

describe("POST /api/inspections/[id]/close — auth + body", () => {
  it("401 unauthed", async () => {
    getServerSession.mockResolvedValueOnce(null);
    const res = await POST(makeReq(), routeParams);
    expect(res.status).toBe(401);
  });

  it("400 when closeSummary missing", async () => {
    getServerSession.mockResolvedValueOnce({ user: { id: "u_1" } });
    const res = await POST(makeReq({}), routeParams);
    expect(res.status).toBe(400);
  });

  it("404 when tenancy fails", async () => {
    getServerSession.mockResolvedValueOnce({ user: { id: "u_1" } });
    resolveInspectionWrite.mockResolvedValueOnce({
      ok: false,
      status: 404,
      reason: "Inspection not found",
    });
    const res = await POST(makeReq(), routeParams);
    expect(res.status).toBe(404);
  });
});

describe("POST /api/inspections/[id]/close — preconditions", () => {
  it("409 with missing[] when invoice not paid", async () => {
    getServerSession.mockResolvedValueOnce({
      user: { id: "u_1", name: "A", role: "USER" },
    });
    assertInspectionTenancy.mockResolvedValueOnce({
      ok: true,
      data: { id: "ins_1", userId: "u_1", workspaceId: "ws_1" },
    });
    loadTransitionContext.mockResolvedValueOnce({
      invoiceStatus: "SENT",
      invoiceHasUnreconciledPayment: false,
      reportStatus: "COMPLETED",
      reportDeliveredAt: new Date(),
      handoverCompletedAt: new Date(),
    });
    const res = await POST(makeReq(), routeParams);
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.missing).toContain("invoice_paid");
  });

  it("409 with missing report_sent when report not COMPLETED", async () => {
    getServerSession.mockResolvedValueOnce({
      user: { id: "u_1", name: "A", role: "USER" },
    });
    assertInspectionTenancy.mockResolvedValueOnce({
      ok: true,
      data: { id: "ins_1", userId: "u_1", workspaceId: "ws_1" },
    });
    loadTransitionContext.mockResolvedValueOnce({
      invoiceStatus: "PAID",
      invoiceHasUnreconciledPayment: false,
      reportStatus: "DRAFT",
      reportDeliveredAt: new Date(),
      handoverCompletedAt: new Date(),
    });
    const res = await POST(makeReq(), routeParams);
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.missing).toContain("report_sent");
  });

  it("409 with missing report_sent when COMPLETED has no delivery evidence", async () => {
    getServerSession.mockResolvedValueOnce({
      user: { id: "u_1", name: "A", role: "ADMIN" },
    });
    loadTransitionContext.mockResolvedValueOnce({
      invoiceStatus: "PAID",
      invoiceHasUnreconciledPayment: false,
      reportStatus: "COMPLETED",
      reportDeliveredAt: null,
      handoverCompletedAt: new Date(),
    });

    const res = await POST(makeReq(), routeParams);

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.missing).toContain("report_sent");
    expect(inspectionUpdateMany).not.toHaveBeenCalled();
  });

  it("409 asking for reconciliation when a PAID invoice has an unreconciled payment", async () => {
    getServerSession.mockResolvedValueOnce({
      user: { id: "u_1", name: "A", role: "MANAGER" },
    });
    loadTransitionContext.mockResolvedValueOnce({
      invoiceStatus: "PAID",
      invoiceHasUnreconciledPayment: true,
      reportStatus: "COMPLETED",
      reportDeliveredAt: new Date(),
      handoverCompletedAt: new Date(),
    });

    const res = await POST(makeReq(), routeParams);

    expect(res.status).toBe(409);
    expect((await res.json()).reasons).toEqual([expect.stringMatching(/^Reconcile/)]);
    expect(inspectionUpdateMany).not.toHaveBeenCalled();
  });

  it("409 status_drift when CAS finds row already CLOSED", async () => {
    getServerSession.mockResolvedValueOnce({
      user: { id: "u_1", name: "A", role: "USER" },
    });
    assertInspectionTenancy.mockResolvedValueOnce({
      ok: true,
      data: { id: "ins_1", userId: "u_1", workspaceId: "ws_1" },
    });
    loadTransitionContext.mockResolvedValueOnce({
      invoiceStatus: "PAID",
      invoiceHasUnreconciledPayment: false,
      reportStatus: "COMPLETED",
      reportDeliveredAt: new Date(),
      handoverCompletedAt: new Date(),
    });
    inspectionUpdateMany.mockResolvedValueOnce({ count: 0 });
    const res = await POST(makeReq(), routeParams);
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.missing).toContain("status_drift");
  });
});

describe("POST /api/inspections/[id]/close — fresh Progress authority", () => {
  it("denies a DB-fresh USER even when the JWT still claims ADMIN", async () => {
    getServerSession.mockResolvedValueOnce({
      user: { id: "u_1", name: "Stale Admin", role: "ADMIN" },
    });
    userFindUnique.mockResolvedValueOnce({ role: "USER" });

    const res = await POST(makeReq(), routeParams);

    expect(res.status).toBe(403);
    expect(inspectionUpdateMany).not.toHaveBeenCalled();
  });

  it.each(["MANAGER", "ADMIN"])(
    "allows a DB-fresh %s even when the JWT role is stale",
    async (role) => {
      getServerSession.mockResolvedValueOnce({
        user: { id: "u_1", name: "Closer", role: "USER" },
      });
      userFindUnique.mockResolvedValueOnce({ role });

      const res = await POST(makeReq(), routeParams);

      expect(res.status).toBe(200);
      expect(resolveInspectionWrite).toHaveBeenCalledWith(
        expect.objectContaining({
          user: expect.objectContaining({ role }),
        }),
        "ins_1",
      );
      expect(writeLifecycleTransition).toHaveBeenCalledWith(
        expect.objectContaining({
          transitionKey: "close_claim",
          fromState: "INVOICE_PAID",
          actorRole: role,
        }),
      );
    },
  );
});

describe("POST /api/inspections/[id]/close — happy path", () => {
  it("200 + writes transition + fire-and-forget SP-E mirror", async () => {
    getServerSession.mockResolvedValueOnce({
      user: { id: "u_1", name: "Alice Tradie", role: "USER" },
    });
    assertInspectionTenancy.mockResolvedValueOnce({
      ok: true,
      data: { id: "ins_1", userId: "u_1", workspaceId: "ws_1" },
    });
    loadTransitionContext.mockResolvedValueOnce({
      invoiceStatus: "PAID",
      invoiceHasUnreconciledPayment: false,
      reportStatus: "COMPLETED",
      reportDeliveredAt: new Date(),
      handoverCompletedAt: new Date(),
    });

    const res = await POST(makeReq(), routeParams);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.transitionId).toBe("trans_1");

    expect(inspectionUpdateMany).toHaveBeenCalledTimes(1);
    const casCall = inspectionUpdateMany.mock.calls[0][0];
    expect(casCall.where.status).toBe("IN_BILLING");
    expect(casCall.data.status).toBe("CLOSED");

    expect(writeLifecycleTransition).toHaveBeenCalledTimes(1);
    expect(writeLifecycleTransition).toHaveBeenCalledWith(
      expect.objectContaining({
        guardSnapshot: expect.objectContaining({
          preconditions: {
            invoice_paid: true,
            report_sent: true,
          },
          evidence: expect.objectContaining({
            invoiceStatus: "PAID",
            invoiceHasUnreconciledPayment: false,
            reportStatus: "COMPLETED",
            reportDeliveredAt: expect.any(String),
          }),
        }),
      }),
    );
    expect(claimProgressUpdateMany).toHaveBeenCalledTimes(1);

    // Wait a microtask for the fire-and-forget chain to flush.
    await new Promise((r) => setTimeout(r, 10));
    expect(exportClosedJobToBYOKStorage).toHaveBeenCalledWith("ins_1");
  });

  it("200 even when SP-E export throws (fire-and-forget per rule 13)", async () => {
    getServerSession.mockResolvedValueOnce({
      user: { id: "u_1", name: "Alice", role: "USER" },
    });
    assertInspectionTenancy.mockResolvedValueOnce({
      ok: true,
      data: { id: "ins_1", userId: "u_1", workspaceId: "ws_1" },
    });
    loadTransitionContext.mockResolvedValueOnce({
      invoiceStatus: "PAID",
      invoiceHasUnreconciledPayment: false,
      reportStatus: "COMPLETED",
      reportDeliveredAt: new Date(),
      handoverCompletedAt: new Date(),
    });
    exportClosedJobToBYOKStorage.mockRejectedValueOnce(
      new Error("supabase down"),
    );

    const res = await POST(makeReq(), routeParams);
    expect(res.status).toBe(200);
    await new Promise((r) => setTimeout(r, 10));
  });
});

describe("POST /api/inspections/[id]/close — close readiness", () => {
  const session = { user: { id: "u_1", name: "Alice", role: "USER" } };

  it("runs the readiness checks on the inspection and records the real ClaimProgress state as fromState", async () => {
    getServerSession.mockResolvedValueOnce(session);
    claimProgressFindFirst.mockResolvedValue({ reportId: "rep_1", currentState: "INVOICE_ISSUED" });

    const res = await POST(makeReq(), routeParams);

    expect(res.status).toBe(200);
    expect(prismaTransaction).toHaveBeenCalledWith(expect.any(Function));
    const [inspection, report] = queryRaw.mock.calls;
    expect(inspection[0].join("?").replace(/\s+/g, " ")).toMatch(/FROM "Inspection".*"userId".*"workspaceId".*FOR UPDATE/);
    expect(inspection.slice(1)).toEqual(["ins_1", "owner", "ws_1"]);
    expect(report[0].join("?")).toMatch(/FROM "Report".*FOR UPDATE NOWAIT/);
    expect(report[1]).toBe("rep_1");
    const tables = ["WHSIncident", "ScopeVariation", "Invoice", "InvoicePayment", "ClaimProgress"];
    for (const [index, table] of tables.entries()) {
      const [sql, ...params] = queryRaw.mock.calls[index + 2];
      const statement = sql.join("?").replace(/\s+/g, " ");
      expect(statement).toContain(`FROM "${table}"`);
      expect(statement).toMatch(/ORDER BY .*id.* FOR /);
      expect(statement).toContain(["Invoice", "ClaimProgress"].includes(table) ? "FOR UPDATE NOWAIT" : "FOR SHARE NOWAIT");
      expect(params).toContain(table.startsWith("Invoice") ? "rep_1" : "ins_1");
    }
    for (const read of [loadTransitionContext, claimProgressFindFirst, closeReadinessChecks]) {
      expect(queryRaw.mock.invocationCallOrder[6]).toBeLessThan(read.mock.invocationCallOrder[0]);
    }
    expect(closeReadinessChecks).toHaveBeenCalledWith(
      expect.objectContaining({ inspection: expect.objectContaining({ updateMany: inspectionUpdateMany }) }),
      "ins_1",
    );
    expect(writeLifecycleTransition).toHaveBeenCalledWith(
      expect.objectContaining({ fromState: "INVOICE_ISSUED" }),
    );
    expect(claimProgressUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ previousState: "INVOICE_ISSUED" }),
      }),
    );
  });

  it("409 with plain-English reasons, and no state change or audit row, when a check fails", async () => {
    getServerSession.mockResolvedValueOnce(session);
    closeReadinessChecks.mockResolvedValue({
      passed: false,
      reason: "2 high or critical WHS incidents are still open.",
      snapshot: { openWhs: 2 },
    });

    const res = await POST(makeReq(), routeParams);

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.reasons).toEqual([
      "2 high or critical WHS incidents are still open.",
    ]);
    expect(body.missing).toEqual([]);
    expect(res.headers.get("X-RestoreAssist-Idempotency-No-Cache")).toBe("true");
    expect(inspectionUpdateMany).not.toHaveBeenCalled();
    expect(writeLifecycleTransition).not.toHaveBeenCalled();
    expect(claimProgressUpdateMany).not.toHaveBeenCalled();
    expect(exportClosedJobToBYOKStorage).not.toHaveBeenCalled();
  });

  const PAID = {
    id: "inv_1", userId: "u_1", invoiceNumber: "RA-1", status: "PAID",
    subtotalExGST: 1000, gstAmount: 100, totalIncGST: 1100, amountDue: 0,
  };

  it.each(["job", "variation"])("hides the %s payment blocker without financial access", async (source) => {
    getServerSession.mockResolvedValueOnce(session);
    canSeeMoney.mockResolvedValueOnce(false);
    if (source === "job") {
      loadTransitionContext.mockResolvedValueOnce({ invoiceStatus: "SENT", reportDeliveredAt: new Date(), reportStatus: "COMPLETED" });
    } else {
      invoiceFindMany.mockResolvedValue([{ ...PAID, status: "SENT", amountDue: 12345 }]);
    }

    const res = await POST(makeReq(), routeParams);
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.reasons).toEqual([expect.stringMatching(/office/i)]);
    expect(JSON.stringify(body)).not.toMatch(/invoice|paid|payment|SENT|12345|123.45|RA-1/i);
    expect(inspectionUpdateMany).not.toHaveBeenCalled();
  });

  it("shows the balance in Australian dollars to financial viewers", async () => {
    getServerSession.mockResolvedValueOnce(session);
    invoiceFindMany.mockResolvedValue([{ ...PAID, status: "SENT", amountDue: 123456 }]);
    const res = await POST(makeReq(), routeParams);
    expect(res.status).toBe(409);
    expect((await res.json()).reasons[0]).toContain("$1,234.56");
    expect(res.headers.get("X-RestoreAssist-Idempotency-No-Cache")).toBe("true");
  });

  it("shows the invoice currency on a New Zealand balance", async () => {
    getServerSession.mockResolvedValueOnce(session);
    invoiceFindMany.mockResolvedValue([{ ...PAID, currency: "NZD", status: "SENT", amountDue: 123456 }]);
    const res = await POST(makeReq(), routeParams);
    expect(res.status).toBe(409);
    const expected = new Intl.NumberFormat("en-AU", { style: "currency", currency: "NZD" }).format(1234.56);
    expect((await res.json()).reasons[0]).toContain(expected);
    expect(invoiceFindMany.mock.calls[0][0].select.currency).toBe(true);
  });

  it.each([
    { code: "P2034" },
    { code: "P2010", meta: { code: "40P01" } },
    { code: "P2010", meta: { code: "55P03" } },
    { code: "P2010", meta: { driverAdapterError: { cause: { originalCode: "55P03" } } } },
    { code: "P2028" },
  ])("allows a fresh attempt after a lock conflict %j", async (error) => {
    getServerSession.mockResolvedValueOnce(session);
    prismaTransaction.mockRejectedValueOnce(error);
    const res = await POST(makeReq(), routeParams);
    expect(res.status).toBe(409);
    expect(res.headers.get("X-RestoreAssist-Idempotency-No-Cache")).toBe("true");
  });

  it("stops before reading evidence if the inspection leaves scope", async () => {
    getServerSession.mockResolvedValueOnce(session);
    const where = { id: "ins_1", OR: [{ userId: "owner" }] };
    resolveInspectionWrite.mockResolvedValueOnce({ ok: true, data: { inspectionManyWhere: where } });
    queryRaw.mockResolvedValueOnce([]);
    expect((await POST(makeReq(), routeParams)).status).toBe(409);
    expect(inspectionFindFirst).toHaveBeenCalledWith(expect.objectContaining({ where }));
    expect(loadTransitionContext).not.toHaveBeenCalled();
    expect(closeReadinessChecks).not.toHaveBeenCalled();
    expect(inspectionUpdateMany).not.toHaveBeenCalled();
  });

  it.each(["WHS_HOLD", "DISPUTED", "WITHDRAWN"])(
    "leaves a report-only claim in %s unlinked", async (currentState) => {
      getServerSession.mockResolvedValueOnce(session);
      claimProgressFindFirst.mockResolvedValueOnce(null).mockResolvedValue({
        id: "cp_1", reportId: "rep_1", inspectionId: null, version: 1, currentState,
      });
      const res = await POST(makeReq(), routeParams);
      expect(res.status).toBe(409);
      expect(res.headers.get("X-RestoreAssist-Idempotency-No-Cache")).toBe("true");
      expect(inspectionUpdateMany).not.toHaveBeenCalled();
      expect(claimProgressUpdateMany).not.toHaveBeenCalled();
      expect(writeLifecycleTransition).not.toHaveBeenCalled();
    },
  );

  it("requires clearance even after all WHS incidents are closed", async () => {
    getServerSession.mockResolvedValueOnce(session);
    claimProgressFindFirst.mockResolvedValue({ reportId: "rep_1", currentState: "WHS_HOLD" });
    const res = await POST(makeReq(), routeParams);
    expect(res.status).toBe(409);
    expect((await res.json()).reasons[0]).toMatch(/clear the WHS hold/i);
    expect(inspectionUpdateMany).not.toHaveBeenCalled();
  });

  it("rolls back if a claim appears after both lookups", async () => {
    getServerSession.mockResolvedValueOnce(session);
    claimProgressFindFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(null)
      .mockResolvedValue({ id: "late", version: 1, currentState: "DISPUTED" });
    const res = await POST(makeReq(), routeParams);
    expect(res.status).toBe(409);
    expect(claimProgressUpdateMany).not.toHaveBeenCalled();
    expect(exportClosedJobToBYOKStorage).not.toHaveBeenCalled();
  });

  it.each(["INTAKE", "DRYING_ACTIVE", "VARIATION_REVIEW", "INVOICE_ISSUED"])("links and closes a report-only claim in %s", async (currentState) => {
    getServerSession.mockResolvedValueOnce(session);
    inspectionFindFirst.mockResolvedValue({ userId: "owner", workspaceId: "ws_1", createdAt: new Date(), reportId: "rep_9" });
    queryRaw.mockResolvedValueOnce([{ reportId: "rep_9" }]);
    claimProgressFindFirst
      .mockResolvedValueOnce(null) // nothing keyed by the job
      .mockResolvedValueOnce({ id: "cp_9", reportId: "rep_9", inspectionId: null, version: 4, currentState })
      .mockResolvedValue({ id: "cp_9", version: 4 }); // the mirror finds it by the job once linked

    const res = await POST(makeReq(), routeParams);

    expect(res.status, await res.clone().text()).toBe(200);
    expect(claimProgressFindFirst.mock.calls[1][0].where).toEqual({ reportId: "rep_9" });
    expect(queryRaw.mock.calls[1][1]).toBe("rep_9");
    // Linked to the job so the audit row, the mirror and a later reopen find it.
    expect(claimProgressUpdateMany).toHaveBeenCalledWith({
      where: { id: "cp_9", inspectionId: null, version: 4 },
      data: { inspectionId: "ins_1" },
    });
    expect(writeLifecycleTransition).toHaveBeenCalledWith(
      expect.objectContaining({ fromState: currentState }),
    );
    expect(claimProgressUpdateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ currentState: "CLOSED" }) }),
    );
  });

  it.each([true, false])("blocks an unreconciled paid variation with financial access %s", async (access) => {
    getServerSession.mockResolvedValueOnce(session);
    canSeeMoney.mockResolvedValueOnce(access);
    invoiceFindMany.mockResolvedValue([
      PAID, { ...PAID, id: "variation" }, { ...PAID, id: "void", status: "CANCELLED" },
    ]);
    paymentFindFirst.mockResolvedValue({ id: "payment" });

    const res = await POST(makeReq(), routeParams);
    expect(res.status).toBe(409);
    expect(paymentFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        reconciled: false,
        OR: [
          { invoiceId: { in: [PAID.id, "variation"] } },
          { allocations: { some: { invoiceId: { in: [PAID.id, "variation"] } } } },
        ],
      },
    }));
    const body = await res.json();
    if (access) expect(body.reasons[0]).toMatch(/reconcil/i);
    else {
      expect(body.reasons).toEqual(["Ask the office to check the job before closing it."]);
      expect(JSON.stringify(body)).not.toMatch(/invoice|paid|payment|reconcil/i);
    }
    expect(inspectionUpdateMany).not.toHaveBeenCalled();
    expect(writeLifecycleTransition).not.toHaveBeenCalled();
  });

  it.each(["INVOICE_PAID", "CLOSED", null])("blocks an unpaid variation with claim state %s", async (state) => {
    getServerSession.mockResolvedValueOnce(session);
    claimProgressFindFirst.mockResolvedValue(state && { currentState: state, inspectionId: "ins_1", reportId: "rep_1" });
    invoiceFindMany.mockResolvedValue([
      { ...PAID, id: "inv_var", invoiceNumber: "RA-2", status: "SENT", amountDue: 500 },
      PAID,
    ]);

    const res = await POST(makeReq(), routeParams);

    expect(res.status).toBe(409);
    expect(invoiceFindMany).toHaveBeenCalledWith(expect.objectContaining({ where: { reportId: "rep_1" } }));
    expect((await res.json()).reasons[0]).toMatch(/Every invoice on this claim must be paid first: Invoice RA-2/);
    expect(inspectionUpdateMany).not.toHaveBeenCalled();
    expect(writeLifecycleTransition).not.toHaveBeenCalled();
  });

  it.each(["ins_1", null])("preserves CLOSED and links the claim if needed (inspectionId %s)", async (inspectionId) => {
    getServerSession.mockResolvedValueOnce(session);
    if (!inspectionId) claimProgressFindFirst.mockResolvedValueOnce(null);
    claimProgressFindFirst.mockResolvedValue({
      id: "cp_1", reportId: "rep_1", inspectionId, version: 2, currentState: "CLOSED",
    });

    const res = await POST(makeReq(), routeParams);

    expect(res.status).toBe(200);
    expect(inspectionUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "CLOSED" }) }),
    );
    if (inspectionId) {
      expect(claimProgressUpdateMany).not.toHaveBeenCalled();
    } else {
      expect(claimProgressUpdateMany).toHaveBeenCalledTimes(1);
      expect(claimProgressUpdateMany).toHaveBeenCalledWith({
        where: { id: "cp_1", inspectionId: null, version: 2 },
        data: { inspectionId: "ins_1" },
      });
      expect(claimProgressUpdateMany.mock.invocationCallOrder[0]).toBeLessThan(
        writeLifecycleTransition.mock.invocationCallOrder[0],
      );
    }
    expect(writeLifecycleTransition).toHaveBeenCalledWith(
      expect.objectContaining({ fromState: "CLOSED", toState: "CLOSED", auditAction: "JOB_CLOSED" }),
    );
  });

  it("returns 409 before auditing if a CLOSED report-only claim could not be linked", async () => {
    getServerSession.mockResolvedValueOnce(session);
    claimProgressFindFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({
      id: "cp_1", reportId: "rep_1", inspectionId: null, version: 2, currentState: "CLOSED",
    });
    claimProgressUpdateMany.mockResolvedValueOnce({ count: 0 });

    expect((await POST(makeReq(), routeParams)).status).toBe(409);
    expect(writeLifecycleTransition).not.toHaveBeenCalled();
  });

  it("refuses while an invoice a manager raised on the report is unpaid", async () => {
    getServerSession.mockResolvedValueOnce(session);
    invoiceFindMany.mockResolvedValue([
      { ...PAID, userId: "u_1" },
      { ...PAID, id: "managers", userId: "manager", invoiceNumber: "OTHER-99", status: "SENT", amountDue: 98765 },
    ]);
    const res = await POST(makeReq(), routeParams);
    expect(res.status).toBe(409);
    const text = await res.text();
    expect(text).toContain("Someone else raised an invoice");
    expect(text).not.toMatch(/OTHER-99|987\.65/);
    expect(inspectionUpdateMany).not.toHaveBeenCalled();
  });

  it("leaves a report-only claim alone when the person can't open its report", async () => {
    getServerSession.mockResolvedValueOnce(session);
    assertReportTenancy.mockResolvedValue({ ok: false, status: 404, reason: "Report not found" });
    claimProgressFindFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({
      id: "cp_2", inspectionId: null, reportId: "rep_1", currentState: "INVOICE_PAID", version: 1,
    });
    const res = await POST(makeReq(), routeParams);
    expect(res.status).toBe(409);
    expect((await res.json()).reasons).toEqual([expect.stringMatching(/report you can't open/)]);
    expect(claimProgressUpdateMany).not.toHaveBeenCalled();
    expect(inspectionUpdateMany).not.toHaveBeenCalled();
  });

  it("doesn't reveal or close a linked claim when the person can't open its report", async () => {
    getServerSession.mockResolvedValueOnce(session);
    assertReportTenancy.mockResolvedValue({ ok: false, status: 404, reason: "Report not found" });
    claimProgressFindFirst.mockResolvedValue({
      id: "cp_1", inspectionId: "ins_1", reportId: "rep_1", currentState: "DISPUTED", version: 1,
    });
    const res = await POST(makeReq(), routeParams);
    expect(res.status).toBe(409);
    expect(JSON.stringify(await res.json())).not.toMatch(/disput/i);
    expect(inspectionUpdateMany).not.toHaveBeenCalled();
  });

  it("asks for reconciliation, not payment, when the job's invoice is already paid", async () => {
    getServerSession.mockResolvedValueOnce(session);
    loadTransitionContext.mockResolvedValueOnce({
      invoiceStatus: "PAID", invoiceHasUnreconciledPayment: true,
      reportStatus: "COMPLETED", reportDeliveredAt: new Date(),
    });
    const body = await (await POST(makeReq(), routeParams)).json();
    expect(body.missing).not.toContain("invoice_paid");
    expect(body.reasons).toEqual([expect.stringMatching(/^Reconcile/)]);
  });

  it("refuses when the report's claim is linked to another job", async () => {
    getServerSession.mockResolvedValueOnce(session);
    claimProgressFindFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({
      id: "cp_2", inspectionId: "ins_2", reportId: "rep_1", currentState: "DISPUTED", version: 1,
    });
    const res = await POST(makeReq(), routeParams);
    expect(res.status).toBe(409);
    expect((await res.json()).reasons).toEqual([expect.stringMatching(/different job/i)]);
    expect(inspectionUpdateMany).not.toHaveBeenCalled();
    expect(writeLifecycleTransition).not.toHaveBeenCalled();
  });

  it("refuses a claim linked to a different report even without financial access", async () => {
    getServerSession.mockResolvedValueOnce(session);
    canSeeMoney.mockResolvedValue(false);
    claimProgressFindFirst.mockResolvedValue({
      id: "cp_1", inspectionId: "ins_1", reportId: "rep_2", currentState: "INVOICE_PAID", version: 1,
    });
    const res = await POST(makeReq(), routeParams);
    expect(res.status).toBe(409);
    expect((await res.json()).reasons).toEqual([expect.stringMatching(/different report/i)]);
    expect(inspectionUpdateMany).not.toHaveBeenCalled();
    expect(claimProgressUpdateMany).not.toHaveBeenCalled();
    expect(writeLifecycleTransition).not.toHaveBeenCalled();
  });

  it("requires both invoice and delivery evidence when the inspection has no report", async () => {
    getServerSession.mockResolvedValueOnce(session);
    inspectionFindFirst.mockResolvedValue({ userId: "owner", workspaceId: "ws_1", createdAt: new Date(), reportId: null });
    queryRaw.mockResolvedValueOnce([{ reportId: null }]);
    loadTransitionContext.mockResolvedValueOnce({
      invoiceStatus: null, invoiceHasUnreconciledPayment: false,
      reportStatus: null, reportDeliveredAt: null,
    });

    const res = await POST(makeReq(), routeParams);
    expect(res.status).toBe(409);
    expect((await res.json()).missing).toEqual(expect.arrayContaining(["invoice_paid", "report_sent"]));
    expect(inspectionUpdateMany).not.toHaveBeenCalled();
    expect(queryRaw).toHaveBeenCalledTimes(4);
    expect(invoiceFindMany).not.toHaveBeenCalled();
  });

  it.each(["DISPUTED", "WITHDRAWN"])("409 and no change for a %s claim", async (state) => {
    getServerSession.mockResolvedValueOnce(session);
    claimProgressFindFirst.mockResolvedValue({ id: "cp_1", reportId: "rep_1", inspectionId: "ins_1", version: 1, currentState: state });

    const res = await POST(makeReq(), routeParams);

    expect(res.status).toBe(409);
    expect(inspectionUpdateMany).not.toHaveBeenCalled();
    expect(claimProgressUpdateMany).not.toHaveBeenCalled();
  });

  it("409 'refresh and try again' when the claim moved on during the close", async () => {
    getServerSession.mockResolvedValueOnce(session);
    claimProgressFindFirst.mockResolvedValue({ id: "cp_1", reportId: "rep_1", inspectionId: "ins_1", version: 1, currentState: "INVOICE_PAID" });
    claimProgressUpdateMany.mockResolvedValue({ count: 0 });

    const res = await POST(makeReq(), routeParams);

    expect(res.status).toBe(409);
    expect(JSON.stringify(await res.json())).toContain("This job changed. Refresh and try again.");
  });

  // The payment gate (loadTransitionContext) is mocked as passed here; in
  // production it needs the job's paid invoice, so this covers only the
  // claim-progress side: no ClaimProgress row is not an error.
  it("with no ClaimProgress row, closes and records the INVOICE_PAID default", async () => {
    getServerSession.mockResolvedValueOnce(session);
    claimProgressFindFirst.mockResolvedValue(null);

    const res = await POST(makeReq(), routeParams);

    expect(res.status).toBe(200);
    expect(closeReadinessChecks).toHaveBeenCalledWith(expect.anything(), "ins_1");
    expect(writeLifecycleTransition).toHaveBeenCalledWith(
      expect.objectContaining({ fromState: "INVOICE_PAID" }),
    );
  });
});
