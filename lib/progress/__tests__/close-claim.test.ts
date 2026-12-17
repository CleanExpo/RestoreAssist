import { beforeEach, expect, it, vi } from "vitest";
import { transition } from "../service";
import { recordTransitionBlocked } from "@/lib/telemetry/progress";

const { prisma, tx } = vi.hoisted(() => {
  const evidence = () => ({
    invoice: { findMany: vi.fn().mockResolvedValue([{ id: "inv", status: "PAID" }]) },
    invoicePayment: { findFirst: vi.fn().mockResolvedValue(null) },
    inspection: { findFirst: vi.fn().mockResolvedValue({ id: "job", userId: "tech", createdAt: new Date() }) },
    report: { findUnique: vi.fn().mockResolvedValue({ userId: "owner", createdAt: new Date() }) },
    scopeVariation: { count: vi.fn().mockResolvedValue(0) },
    wHSIncident: { count: vi.fn().mockResolvedValue(0) },
    dryingGoalRecord: { findFirst: vi.fn().mockResolvedValue(null) },
  });
  const tx = {
    ...evidence(),
    $queryRaw: vi.fn().mockResolvedValue([{ id: "job", userId: "tech", reportId: "rep" }]),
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
vi.mock("@/lib/organization-credits", () => ({ getResourceTenantOwner: async () => "owner" }));
vi.mock("@/lib/auth/assert-tenancy", () => ({
  assertReportTenancy: async () => ({ ok: true, data: { id: "rep" } }),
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
  expect(tx.$queryRaw.mock.calls[0][0].join("?")).toMatch(/FROM "Inspection".*"reportId".*FOR UPDATE/s);
  expect(tx.$queryRaw.mock.calls[1][0].join("?")).toMatch(/FROM "Report".*FOR UPDATE/);
  expect(tx.$queryRaw.mock.calls[2][0].join("?")).toMatch(/FROM "Inspection".*"reportId"/);
  expect(tx.$queryRaw.mock.calls[3][1]).toBe("job");
  expect(tx.$queryRaw.mock.invocationCallOrder[9]).toBeLessThan(tx.invoice.findMany.mock.invocationCallOrder[0]);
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
    prisma.invoice.findMany.mockResolvedValueOnce([{ id: "inv", status: "SENT", amountDue: 42, currency: "AUD" }]);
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

it.each([null, "job"])("excludes another account's unpaid invoice on both reads with inspection link %s", async (inspectionId) => {
  prisma.claimProgress.findUnique.mockResolvedValueOnce({
    id: "cp", reportId: "rep", inspectionId, currentState: "INVOICE_PAID", version: 1,
  });
  for (const db of [prisma, tx]) {
    db.invoice.findMany.mockImplementationOnce(({ where }) => [
      { id: "paid", userId: "owner", status: "PAID" },
      { id: "other", userId: "other", status: "SENT", amountDue: 98765, currency: "AUD" },
    ].filter(row => !where.userId || where.userId.in.includes(row.userId)));
  }
  expect(await transition(args)).toMatchObject({ ok: true });
  for (const db of [prisma, tx]) {
    expect(db.invoice.findMany.mock.calls[0][0].where).toEqual({
      reportId: "rep", userId: { in: ["tech", "owner"] },
    });
  }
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
  tx.$queryRaw.mockResolvedValueOnce([{ id: "job", userId: "tech", reportId: "other" }]);
  expect(await transition(args)).toMatchObject({
    ok: false, code: "GUARD_FAILED", message: expect.stringContaining("different report"),
  });
  expect(tx.claimProgress.updateMany).not.toHaveBeenCalled();
});

it("starts again when the job behind the invoice accounts changed before the lock", async () => {
  prisma.inspection.findFirst.mockResolvedValueOnce(null);
  expect(await transition(args)).toMatchObject({ ok: false, code: "STALE_VERSION" });
  expect(tx.claimProgress.updateMany).not.toHaveBeenCalled();
});
