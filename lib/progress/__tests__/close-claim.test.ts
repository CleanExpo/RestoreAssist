import { beforeEach, expect, it, vi } from "vitest";
import { transition } from "../service";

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
  expect(tx.$queryRaw.mock.calls[2][1]).toBe("job");
  expect(tx.$queryRaw.mock.invocationCallOrder[8]).toBeLessThan(tx.invoice.findMany.mock.invocationCallOrder[0]);
  expect(tx.claimProgress.updateMany).not.toHaveBeenCalled();
  expect(tx.progressTransition.create).not.toHaveBeenCalled();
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
