import { beforeEach, describe, expect, it, vi } from "vitest";

// RA-8494: the caller here may see money; the money rule is proven in
// technician-no-money.test.ts (see lib/auth/__mocks__/redact-money.ts).
vi.mock("@/lib/auth/redact-money");
import { NextRequest } from "next/server";
import { asked as askClientFor, job } from "@/lib/estimate/__tests__/helpers/asked";

const getServerSession = vi.fn();
const estimateFindUnique = vi.fn();
const estimateUpdateMany = vi.fn();
const reportApprovalFindFirst = vi.fn();
const checkBillingCompleteness = vi.fn();
const recordMutationAudit = vi.fn();
const freezeEstimateApprovalSnapshot = vi.fn();
/** What was kept when the client was asked, and the job as it is now. */
const asked: { record: unknown; job: ReturnType<typeof job> | null } = { record: null, job: null };

vi.mock("next-auth", () => ({
  getServerSession: (...args: unknown[]) => getServerSession(...args),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/prisma", () => {
  const estimate = {
    findUnique: (...args: unknown[]) => estimateFindUnique(...args),
    updateMany: (...args: unknown[]) => estimateUpdateMany(...args),
  };
  const prisma = {
    estimate,
    reportApproval: {
      findFirst: (...args: unknown[]) => reportApprovalFindFirst(...args),
    },
    securityEvent: { findMany: async () => (asked.record ? [asked.record] : []) },
    // RA-8809: the real access rule runs; the report is the caller's own.
    user: { findUnique: async () => null },
    report: {
      findUniqueOrThrow: async () => asked.job,
      findFirst: async () => ({
        userId: "user_1",
        createdAt: new Date("2026-08-01T00:00:00.000Z"),
      }),
    },
    $queryRaw: async () => [],
    // Every transition runs in one transaction with the same delegates.
    $transaction: (cb: (tx: unknown) => unknown) => cb(prisma),
  };
  return { prisma };
});
vi.mock("@/lib/estimate/approval-snapshot", () => ({
  freezeEstimateApprovalSnapshot: (...args: unknown[]) =>
    freezeEstimateApprovalSnapshot(...args),
}));
vi.mock("@/lib/billing-completeness-check", () => ({
  checkBillingCompleteness: (...args: unknown[]) =>
    checkBillingCompleteness(...args),
}));
vi.mock("@/lib/audit-log", async (original) => ({
  ...(await original<object>()),
  recordMutationAudit: (...args: unknown[]) => recordMutationAudit(...args),
}));

import { PATCH } from "../route";

const respondedAt = new Date("2026-08-09T10:00:00.000Z");

function request(status: string) {
  return new NextRequest("http://localhost/api/estimates/estimate_1/status", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ status }),
  });
}

const params = { params: Promise.resolve({ id: "estimate_1" }) };

function estimate(status: string) {
  return {
    id: "estimate_1",
    userId: "user_1",
    reportId: "report_1",
    status,
    version: 2,
    updatedAt: new Date("2026-08-08T10:00:00.000Z"), // before the client's yes
    subtotalExGST: 1000,
    totalIncGST: 1100,
    estimatedDuration: 3,
    metadata: null,
    scope: {
      scopeType: "WATER",
      siteVariables: JSON.stringify({ affectedAreaM2: 10 }),
      complianceNotes: null,
    },
    lineItems: [
      {
        category: "Mitigation/Drying",
        description: "Drying",
        qty: 1,
        subtotal: 1000,
      },
    ],
  };
}

beforeEach(async () => {
  vi.clearAllMocks();
  asked.job = job();
  asked.job.estimates[0].totalIncGST = 1100;
  asked.record = (await askClientFor("COST_ESTIMATE", asked.job, 1100, "approval_1")).record;
  getServerSession.mockResolvedValue({ user: { id: "user_1" } });
  estimateUpdateMany.mockResolvedValue({ count: 1 });
  reportApprovalFindFirst.mockResolvedValue(null);
  checkBillingCompleteness.mockReturnValue({
    complete: true,
    blockers: [],
    warnings: [],
  });
  recordMutationAudit.mockResolvedValue(undefined);
  freezeEstimateApprovalSnapshot.mockResolvedValue(undefined);
});

describe("PATCH /api/estimates/[id]/status", () => {
  it("allows the legal DRAFT to INTERNAL_REVIEW transition", async () => {
    estimateFindUnique
      .mockResolvedValueOnce(estimate("DRAFT"))
      .mockResolvedValueOnce(estimate("INTERNAL_REVIEW"));

    const res = await PATCH(request("INTERNAL_REVIEW"), params);

    expect(res.status).toBe(200);
    expect(estimateUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "estimate_1",
        userId: "user_1",
        status: "DRAFT",
        version: 2,
      },
      data: { status: "INTERNAL_REVIEW", updatedBy: "user_1" },
    });
    expect(checkBillingCompleteness).toHaveBeenCalledTimes(1);
  });

  it("rejects a direct DRAFT to APPROVED transition", async () => {
    estimateFindUnique.mockResolvedValueOnce(estimate("DRAFT"));

    const res = await PATCH(request("APPROVED"), params);

    expect(res.status).toBe(409);
    expect(reportApprovalFindFirst).not.toHaveBeenCalled();
    expect(estimateUpdateMany).not.toHaveBeenCalled();
  });

  it("requires client approval provenance for CLIENT_REVIEW to APPROVED", async () => {
    estimateFindUnique.mockResolvedValueOnce(estimate("CLIENT_REVIEW"));

    const res = await PATCH(request("APPROVED"), params);

    expect(res.status).toBe(409);
    expect(estimateUpdateMany).not.toHaveBeenCalled();
  });

  it("approves only when client approval exists for the current amount", async () => {
    estimateFindUnique
      .mockResolvedValueOnce(estimate("CLIENT_REVIEW"))
      .mockResolvedValueOnce(estimate("APPROVED"));
    reportApprovalFindFirst.mockResolvedValueOnce({
      id: "approval_1",
      reportId: "report_1",
      respondedAt,
      amount: 1100,
    });

    const res = await PATCH(request("APPROVED"), params);

    expect(res.status).toBe(200);
    // Approval freezes the approved lines at the version being approved.
    expect(freezeEstimateApprovalSnapshot).toHaveBeenCalledWith(
      expect.anything(),
      {
        estimateId: "estimate_1",
        userId: "user_1",
        version: 2,
        pricingUserId: "user_1",
      },
    );
    expect(reportApprovalFindFirst).toHaveBeenCalledWith({
      where: {
        reportId: "report_1",
        approvalType: "COST_ESTIMATE",
        status: "APPROVED",
        respondedAt: { not: null },
      },
      select: { id: true, reportId: true, respondedAt: true, amount: true },
    });
    expect(estimateUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "estimate_1",
        userId: "user_1",
        status: "CLIENT_REVIEW",
        version: 2,
      },
      data: {
        status: "APPROVED",
        updatedBy: "user_1",
        approvedAt: respondedAt,
        approverName: "Client portal approval",
        approverRole: "CLIENT",
      },
    });
    expect(recordMutationAudit).toHaveBeenCalledWith(
      expect.objectContaining({
        metadata: {
          from: "CLIENT_REVIEW",
          to: "APPROVED",
          clientApprovalId: "approval_1",
        },
      }),
    );
  });

  const refusesYesTo = async (amount: number) => {
    estimateFindUnique.mockResolvedValueOnce(estimate("CLIENT_REVIEW"));
    reportApprovalFindFirst.mockResolvedValueOnce({
      id: "approval_1",
      reportId: "report_1",
      respondedAt,
      amount,
    });

    const res = await PATCH(request("APPROVED"), params);

    expect(res.status).toBe(409);
    expect(estimateUpdateMany).not.toHaveBeenCalled();
  };

  it("rejects approval when the approved amount differs", () => refusesYesTo(900));

  it.each([1100.01, 1099.99])("rejects a yes to %f, one cent away", (amount) => refusesYesTo(amount));

  it.each<[string, () => void]>([
    ["nobody recorded what was asked", () => void (asked.record = null)],
    ["the job now belongs to another client", () => void (asked.job!.clientId = "c_2")],
  ])("rejects the right amount when %s", async (_why, change) => {
    change();
    await refusesYesTo(1100);
  });

  it("allows APPROVED to LOCKED and rejects leaving LOCKED", async () => {
    estimateFindUnique
      .mockResolvedValueOnce(estimate("APPROVED"))
      .mockResolvedValueOnce(estimate("LOCKED"));

    const lockRes = await PATCH(request("LOCKED"), params);

    expect(lockRes.status).toBe(200);
    expect(reportApprovalFindFirst).not.toHaveBeenCalled();
    expect(freezeEstimateApprovalSnapshot).not.toHaveBeenCalled();

    vi.clearAllMocks();
    getServerSession.mockResolvedValue({ user: { id: "user_1" } });
    estimateFindUnique.mockResolvedValueOnce(estimate("LOCKED"));

    const unlockRes = await PATCH(request("DRAFT"), params);

    expect(unlockRes.status).toBe(409);
    expect(estimateUpdateMany).not.toHaveBeenCalled();
  });
});
