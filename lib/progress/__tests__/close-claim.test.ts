import { beforeEach, expect, it, vi } from "vitest";
import { assertInspectionTenancy } from "@/lib/auth/assert-tenancy";
import { transition } from "../service";
import { recordTransitionBlocked } from "@/lib/telemetry/progress";

const { prisma, tx } = vi.hoisted(() => {
  const evidence = () => ({
    invoice: { findMany: vi.fn().mockResolvedValue([{ id: "inv", status: "PAID" }]) },
    invoicePayment: { findFirst: vi.fn().mockResolvedValue(null) },
    inspection: { findFirst: vi.fn().mockResolvedValue({ id: "job" }) },
    scopeVariation: { count: vi.fn().mockResolvedValue(0) },
    wHSIncident: { count: vi.fn().mockResolvedValue(0) },
    dryingGoalRecord: { findFirst: vi.fn().mockResolvedValue(null) },
  });
  const tx = {
    ...evidence(),
    $executeRaw: vi.fn(),
    $queryRaw: vi.fn().mockResolvedValue([{ id: "job", reportId: "rep" }]),
    claimProgress: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    progressTransition: { create: vi.fn().mockResolvedValue({ id: "event" }) },
  };
  const prisma = {
    ...evidence(),
    claimProgress: { findUnique: vi.fn() },
    $transaction: (work: (db: typeof tx) => unknown) => work(tx),
  };
  return { prisma, tx };
});

vi.mock("@/lib/prisma", () => ({ prisma }));
vi.mock("@/lib/auth/assert-tenancy", () => ({
  assertReportTenancy: async () => ({ ok: true, data: { id: "rep" } }),
  assertInspectionTenancy: vi.fn(async () => ({ ok: true })),
}));
vi.mock("@/lib/telemetry/progress", () => ({
  recordTransitionAttempt: vi.fn(), recordTransitionBlocked: vi.fn(), recordTransitionSuccess: vi.fn(),
}));

const args = { reportId: "rep", actorUserId: "owner", actorName: "Owner", actorRole: "ADMIN", key: "close_claim" } as const;

beforeEach(() => {
  vi.clearAllMocks();
  prisma.claimProgress.findUnique.mockResolvedValue({
    id: "cp", reportId: "rep", inspectionId: null, currentState: "INVOICE_PAID", version: 1,
  });
});

it("locks the report-linked job before rechecking and refuses a newly open incident", async () => {
  tx.wHSIncident.count.mockResolvedValueOnce(1);
  expect(await transition(args)).toMatchObject({ ok: false, code: "GUARD_FAILED", message: expect.stringContaining("WHS") });
  expect(prisma.invoice.findMany).toHaveBeenCalledOnce();
  expect(tx.$queryRaw.mock.calls[0][0].join("?")).toMatch(/FROM "Inspection" WHERE id = .*FOR UPDATE/s);
  expect(tx.$queryRaw.mock.calls[0][1]).toBe("job");
  expect(tx.$queryRaw.mock.calls[1][0].join("?")).toMatch(/FROM "Report".*FOR UPDATE/);
  expect(tx.$queryRaw.mock.calls[2][1]).toBe("job");
  expect(tx.$queryRaw.mock.invocationCallOrder[6]).toBeLessThan(tx.invoice.findMany.mock.invocationCallOrder[0]);
  expect(tx.claimProgress.updateMany).not.toHaveBeenCalled();
  expect(tx.progressTransition.create).not.toHaveBeenCalled();
});

it("refuses a new inspection link between lookup and report lock", async () => {
  prisma.inspection.findFirst.mockResolvedValueOnce(null);
  tx.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: "rep" }]);
  expect(await transition(args)).toMatchObject({ ok: false, code: "STALE_VERSION" });
  expect(tx.claimProgress.updateMany).not.toHaveBeenCalled();
  expect(tx.progressTransition.create).not.toHaveBeenCalled();
});

it.each(["balance", "reconciliation"])("marks %s failures as financial and omits details from telemetry", async (kind) => {
  if (kind === "balance") {
    prisma.invoice.findMany.mockResolvedValueOnce([{
      id: "inv", userId: "owner", report: { userId: "owner" }, status: "SENT", amountDue: 42, currency: "AUD",
    }]);
  } else {
    tx.invoicePayment.findFirst.mockResolvedValueOnce({ id: "payment" });
  }
  expect(await transition(args)).toMatchObject({
    ok: false, code: "GUARD_FAILED", financial: true,
    message: expect.stringContaining(kind === "balance" ? "42" : "Reconcile"),
  });
  expect(recordTransitionBlocked).toHaveBeenCalledWith(expect.objectContaining({
    payload: { code: "GUARD_FAILED", reason: null },
  }));
});

it("refuses while an invoice a manager raised on the claim is unpaid", async () => {
  tx.invoice.findMany.mockResolvedValueOnce([
    { id: "paid", userId: "owner", status: "PAID" },
    { id: "managers", userId: "manager", status: "SENT", amountDue: 98765, currency: "AUD" },
  ]);
  expect(await transition(args)).toMatchObject({ ok: false, code: "GUARD_FAILED", financial: true });
  expect(tx.invoice.findMany.mock.calls[0][0].where).toEqual({ reportId: "rep" });
  expect(tx.claimProgress.updateMany).not.toHaveBeenCalled();
});

it("records the locked guard snapshot", async () => {
  prisma.claimProgress.findUnique.mockResolvedValueOnce({
    id: "cp", reportId: "rep", inspectionId: "job", currentState: "INVOICE_PAID", version: 1,
  });
  tx.invoice.findMany.mockResolvedValueOnce([{ id: "new", status: "PAID" }]);
  expect(await transition(args)).toMatchObject({ ok: true });
  expect(tx.$queryRaw.mock.calls[0][1]).toBe("job");
  expect(tx.progressTransition.create.mock.calls[0][0].data.guardSnapshot.invoiceId).toBe("new");
});

it.each(["55P03", "40P01"])("returns the retry conflict for %s", async (code) => {
  tx.$queryRaw.mockRejectedValueOnce({ code: "P2010", meta: { code } });
  expect(await transition(args)).toMatchObject({ ok: false, code: "STALE_VERSION" });
});

it("refuses a claim whose job has moved to another report", async () => {
  prisma.claimProgress.findUnique.mockResolvedValueOnce({
    id: "cp", reportId: "rep", inspectionId: "job", currentState: "INVOICE_PAID", version: 1,
  });
  tx.$queryRaw.mockResolvedValueOnce([{ id: "job", reportId: "other" }]);
  expect(await transition(args)).toMatchObject({
    ok: false, code: "GUARD_FAILED", message: expect.stringContaining("different report"),
  });
  expect(tx.claimProgress.updateMany).not.toHaveBeenCalled();
});

it.each([
  ["close_claim", null], ["close_claim", "job"], ["whs_cleared", null], ["whs_cleared", "job"],
] as const)("refuses %s when the person can't open the claim's job (linked: %s)", async (key, inspectionId) => {
  prisma.claimProgress.findUnique.mockResolvedValueOnce({
    id: "cp", reportId: "rep", inspectionId, version: 1,
    currentState: key === "close_claim" ? "INVOICE_PAID" : "WHS_HOLD",
  });
  vi.mocked(assertInspectionTenancy).mockResolvedValueOnce({ ok: false, status: 404, reason: "Inspection not found" });
  expect(await transition({ ...args, key })).toMatchObject({ ok: false, code: "FORBIDDEN" });
  expect(prisma.wHSIncident.count).not.toHaveBeenCalled();
});

it("clears a WHS hold on a claim that names only its report", async () => {
  prisma.claimProgress.findUnique.mockResolvedValueOnce({
    id: "cp", reportId: "rep", inspectionId: null, currentState: "WHS_HOLD", version: 1,
  });
  const findMany = vi.fn().mockResolvedValue([]);
  Object.assign(prisma.wHSIncident, { findMany });
  Object.assign(tx.wHSIncident, { findMany });
  Object.assign(tx.claimProgress, { findFirst: vi.fn().mockResolvedValue(null) });
  expect(await transition({ ...args, key: "whs_cleared" })).toMatchObject({ ok: true });
  expect(findMany.mock.calls[0][0].where.inspectionId).toBe("job");
  // The next step reads the claim's own job link.
  expect(tx.claimProgress.updateMany.mock.calls.at(-1)![0].data.inspectionId).toBe("job");
});

it("keeps the WHS hold when the job already belongs to another claim", async () => {
  prisma.claimProgress.findUnique.mockResolvedValueOnce({
    id: "cp", reportId: "rep", inspectionId: null, currentState: "WHS_HOLD", version: 1,
  });
  const findMany = vi.fn().mockResolvedValue([]);
  Object.assign(prisma.wHSIncident, { findMany });
  Object.assign(tx.wHSIncident, { findMany });
  Object.assign(tx.claimProgress, { findFirst: vi.fn().mockResolvedValue({ id: "other" }) });
  expect(await transition({ ...args, key: "whs_cleared" })).toMatchObject({ ok: false, code: "GUARD_FAILED" });
  expect(tx.claimProgress.updateMany).not.toHaveBeenCalled();
});

it("keeps the WHS hold when an incident opens while it is being cleared", async () => {
  prisma.claimProgress.findUnique.mockResolvedValueOnce({
    id: "cp", reportId: "rep", inspectionId: "job", currentState: "WHS_HOLD", version: 1,
  });
  Object.assign(prisma.wHSIncident, { findMany: vi.fn().mockResolvedValue([]) });
  Object.assign(tx.wHSIncident, { findMany: vi.fn().mockResolvedValue([{ id: "new", severity: "HIGH" }]) });
  expect(await transition({ ...args, key: "whs_cleared" })).toMatchObject({ ok: false, code: "GUARD_FAILED" });
  expect(tx.claimProgress.updateMany).not.toHaveBeenCalled();
});
