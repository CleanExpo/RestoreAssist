/**
 * A pilot budget from reservation to close, on a real database. Only the two AI
 * providers, their policy and the role lookup are replaced.
 *
 * Runs only when DATABASE_URL is set, as in CI.
 */
import { createHash } from "node:crypto";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const createMessage = vi.hoisted(() => vi.fn());
const dispatch = vi.hoisted(() => vi.fn());
const getServerSession = vi.hoisted(() => vi.fn());
/** Runs before the lock around a provider request is taken. */
const beforeRequest = vi.hoisted(() => vi.fn(async () => undefined));
/** Runs once the lock around a provider request has ended. */
const afterRequest = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock("@anthropic-ai/sdk", () => ({
  default: class Anthropic {
    messages = { create: createMessage };
  },
}));
vi.mock("@/lib/pilot-tester/budget-contract", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/pilot-tester/budget-contract")>();
  return {
    ...actual,
    withPilotWorkspaceProviderAuthority: async (...args: Parameters<typeof actual.withPilotWorkspaceProviderAuthority>) => {
      await beforeRequest();
      const reply = await actual.withPilotWorkspaceProviderAuthority(...args);
      await afterRequest();
      return reply;
    },
  };
});
vi.mock("next-auth", () => ({ getServerSession }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/ai/restoreassist-ai-client", () => ({ restoreAssistAiDispatch: dispatch }));
vi.mock("@/lib/workspace/permissions", () => ({ hasPermission: async () => true }));
vi.mock("@/lib/ai/task-policy", () => ({
  requireAiTaskPolicy: () => ({
    allowedProviderFamilies: ["anthropic-premium"],
    requiresTenantContext: true,
    requiresUsageLogging: true,
    requiresBudgetCheck: true,
    allowsFallback: false,
    maxInputTokens: 120_000,
    maxOutputTokens: 400,
    maxEstimatedCostUsd: 0.02,
  }),
}));

import { POST as deleteAccount } from "@/app/api/account/delete/route";
import { DELETE as deleteOne } from "@/app/api/inspections/[id]/route";
import { DELETE as deleteMany } from "@/app/api/inspections/bulk-delete/route";
import { resolveUnresolvedPilotAdjuster, runAdjusterAgent } from "@/lib/ai/adjuster-agent";
import { PILOT_COMMITTED_ROWS, pilotCommittedUsd } from "@/lib/pilot-tester/committed-cost";
import { reconcilePilotBudget, reservePilotBudget, resolveUnresolvedPilotGeneration, withPilotWorkspaceProviderAuthority } from "@/lib/pilot-tester/budget-contract";
import { deleteKeepingPilotCosts, holdCheckCost, recordLateCheckCost } from "@/lib/pilot-tester/check-cost";
import { judgePilotAssessment, resolveUnresolvedPilotJudge } from "@/lib/pilot-tester/judge";
import { isClash } from "@/lib/pilot-tester/turns";
import { prisma } from "@/lib/prisma";

const HAS_DB = !!process.env.DATABASE_URL;
const S = `pilot-life-${Date.now().toString(36)}`;
const PAYLOAD = { ok: true };
const assessmentSha256 = createHash("sha256").update(JSON.stringify(PAYLOAD)).digest("hex");

const adjusterReply = (estimatedCostUsd: number, usage?: object) => ({
  text: JSON.stringify({
    recommendation: "approve", findings: [], clauseCompliance: [], anomalies: [],
    costReasonableness: "within-range", suggestedQuestions: [],
  }),
  estimatedCostUsd,
  usage,
});
const USAGE = { inputTokens: 10, outputTokens: 10 };

describe.skipIf(!HAS_DB)("pilot budget lifecycle", () => {
  let ownerId = "";
  let workspaceId = "";
  let inspectionId = "";
  let run = 0;

  beforeAll(async () => {
    vi.stubEnv("PILOT_TESTER_JUDGE_API_KEY", "test-key");
    ownerId = (await prisma.user.create({ data: { email: `${S}@test.local`, name: S } })).id;
    workspaceId = (await prisma.workspace.create({
      data: { name: S, slug: S, ownerId, status: "READY", pilotSandboxEnabled: true, aiDailyBudgetUsd: 5 },
    })).id;
    inspectionId = (await prisma.inspection.create({
      data: { inspectionNumber: S, propertyAddress: "1 St", propertyPostcode: "4000", userId: ownerId, workspaceId },
    })).id;
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await prisma.inspection.deleteMany({ where: { id: inspectionId } });
    await prisma.workspace.deleteMany({ where: { id: workspaceId } });
    await prisma.user.deleteMany({ where: { id: ownerId } });
  });

  beforeEach(async () => {
    // The day's spend counts against the next reservation.
    await prisma.pilotBudgetReservation.deleteMany({ where: { workspaceId } });
    createMessage.mockReset().mockResolvedValue({
      content: [{ type: "text", text: JSON.stringify({
        professionalism: 8, specificity: 8, consistency: 8, actionability: 8, rationale: "Clear",
      }) }],
      // 0.01 at the judge's prices.
      usage: { input_tokens: 9_000, output_tokens: 200 },
    });
    dispatch.mockReset().mockResolvedValue(adjusterReply(0.015, USAGE));
  });

  async function reserve(reservedUsd: number) {
    run += 1;
    const { reservationId } = await reservePilotBudget({
      actorUserId: ownerId, workspaceId, runId: `${S}-${run}`, companyKey: "company", jobKey: "job",
      idempotencyKey: `${S}-key-${run}`, ceilingUsd: reservedUsd,
    });
    return reservationId;
  }
  const assessment = async (reservationId: string) => (await prisma.assessmentGeneration.create({
    data: {
      inspectionId, workspaceId, assessmentType: "MOULD", latencyMs: 1, costEstimateUsd: 0,
      reportSections: [], scopeItems: [], estimateLines: [], citations: [],
      pilotArtefactPayload: PAYLOAD, pilotBudgetReservationId: reservationId,
    },
  })).id;
  const judge = (assessmentGenerationId: string) => judgePilotAssessment({
    actorUserId: ownerId, workspaceId, inspectionId, assessmentGenerationId, assessmentSha256,
    idempotencyKey: `judge-${assessmentGenerationId}`,
  });
  const adjust = (assessmentGenerationId: string) => runAdjusterAgent(inspectionId, {
    actorUserId: ownerId, workspaceId, assessmentGenerationId, assessmentSha256,
  });

  const confirmed = (costUsd: number) => ({
    workspaceId, outcome: "CHARGED" as const, costUsd, evidenceReference: "provider invoice 1234", actorUserId: ownerId,
  });

  const resolve = (kind: "JUDGE" | "ADJUSTER", receiptId: string, costUsd: number) =>
    (kind === "JUDGE" ? resolveUnresolvedPilotJudge : resolveUnresolvedPilotAdjuster)({ ...confirmed(costUsd), receiptId });
  const unfinished = (kind: "JUDGE" | "ADJUSTER", job: string, assessmentGenerationId: string, reservationId: string) => {
    const data = {
      workspaceId, reservationId, inspectionId: job, assessmentGenerationId, assessmentSha256,
      status: "UNRESOLVED", authorisedMaxCostUsd: 0.02, costUsd: 0.02,
    };
    return kind === "JUDGE"
      ? prisma.pilotJudgeReceipt.create({ data: { ...data, idempotencyKey: `judge-${assessmentGenerationId}` } })
      : prisma.pilotAdjusterReceipt.create({ data });
  };

  it("counts successful judge and adjuster costs in the next check and at the close", async () => {
    const reservationId = await reserve(0.04);
    const first = await assessment(reservationId);
    const second = await assessment(reservationId);

    await judge(first);
    await adjust(first);
    // 0.025 is spent, so the 0.015 left cannot cover another 0.02.
    await expect(judge(second)).rejects.toThrow(/cannot guarantee/);
    await expect(adjust(second)).rejects.toThrow(/cannot guarantee/);
    expect(createMessage).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledTimes(1);

    const closed = await reconcilePilotBudget(reservationId, workspaceId, ownerId);
    expect(closed.judgeCostUsd).toBeCloseTo(0.01, 10);
    expect(closed.adjusterCostUsd).toBeCloseTo(0.015, 10);
    expect(closed.failedAttemptCostUsd).toBe(0);
    expect(closed.totalActualCostUsd).toBeCloseTo(0.025, 10);
  });

  it.each(["judge", "adjuster"])("keeps every paid result when several %s checks run at once", async (check) => {
    const reservationId = await reserve(1);
    const ids = await Promise.all(Array.from({ length: 6 }, () => assessment(reservationId)));
    const results = await Promise.allSettled(ids.map((id) => (check === "judge" ? judge(id) : adjust(id))));
    const sent = (check === "judge" ? createMessage : dispatch).mock.calls.length;
    expect(results.filter(({ status }) => status === "rejected")).toEqual([]);
    expect(sent).toBe(6);
    const closed = await reconcilePilotBudget(reservationId, workspaceId, ownerId);
    expect(closed.failedAttemptCostUsd).toBe(0);
    expect(closed.totalActualCostUsd).toBeCloseTo(sent * (check === "judge" ? 0.01 : 0.015), 10);
  }, 30_000);

  it.each(["commit", "raw query"])("recognises a clash reported by a %s", async (reportedBy) => {
    const reservationId = await reserve(0.1);
    const data = { failedAttemptCostUsd: { increment: 0 } };
    const change = () => prisma.pilotBudgetReservation.update({ where: { id: reservationId }, data });
    const isolationLevel = "Serializable" as const;
    let error: unknown;
    if (reportedBy === "raw query") {
      error = await prisma.$transaction(async (tx) => {
        await tx.pilotBudgetReservation.count();
        await change();
        await tx.$queryRaw`SELECT "id" FROM "PilotBudgetReservation" WHERE "id" = ${reservationId} FOR UPDATE`;
      }, { isolationLevel }).catch((thrown: unknown) => thrown);
    } else {
      // Each reads what the other then writes, so only one can commit.
      let arrived = 0;
      let release = () => {};
      const both = new Promise<void>((resolve) => { release = resolve; });
      const results = await Promise.allSettled([1, 2].map((n) => prisma.$transaction(async (tx) => {
        await tx.pilotNoChargeApproval.count({ where: { workspaceId } });
        if (++arrived === 2) release();
        await both;
        await tx.pilotNoChargeApproval.create({ data: {
          workspaceId, receiptKind: "JUDGE", receiptId: `${reservationId}-${n}`, evidenceReference: "clash", approvedById: ownerId,
        } });
        await new Promise((done) => setTimeout(done, 200));
      }, { isolationLevel })));
      error = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []))[0];
    }
    expect(error).toBeInstanceOf(Error);
    expect(isClash(error)).toBe(true);
    expect(isClash(new Error("Raw query failed. Code: `23505`. Key 40001"))).toBe(false);
  });

  it.each(["judge", "adjuster"])("uses a paid %s reply when the commit that kept its cost clashed", async (check) => {
    const reservationId = await reserve(0.1);
    const id = await assessment(reservationId);
    afterRequest.mockRejectedValueOnce(Object.assign(new Error("TransactionWriteConflict"), {
      name: "DriverAdapterError", cause: { kind: "TransactionWriteConflict", originalCode: "40001" },
    }));
    await (check === "judge" ? judge(id) : adjust(id));
    expect((check === "judge" ? createMessage : dispatch).mock.calls).toHaveLength(1);
    const closed = await reconcilePilotBudget(reservationId, workspaceId, ownerId);
    expect(closed.totalActualCostUsd).toBeCloseTo(check === "judge" ? 0.01 : 0.015, 10);
  });

  it("ends a judge check at nothing when every request was refused unbilled", async () => {
    const reservationId = await reserve(0.1);
    const headers = { get: (name: string) => (name === "retry-after-ms" ? "1" : null) };
    createMessage.mockReset().mockRejectedValue(Object.assign(new Error("overloaded"), { status: 529, headers }));
    await expect(judge(await assessment(reservationId))).rejects.toThrow(/provider request failed/);
    expect(createMessage).toHaveBeenCalledTimes(3);
    await expect(reconcilePilotBudget(reservationId, workspaceId, ownerId)).resolves.toMatchObject({ totalActualCostUsd: 0 });
  });

  it("ends an adjuster check at nothing when its job cannot be read", async () => {
    const reservationId = await reserve(0.1);
    const id = await assessment(reservationId);
    const read = vi.spyOn(prisma.inspection, "findUnique").mockRejectedValueOnce(new Error("connection lost"));
    await expect(adjust(id)).rejects.toThrow();
    read.mockRestore();
    await expect(reconcilePilotBudget(reservationId, workspaceId, ownerId)).resolves.toMatchObject({ totalActualCostUsd: 0 });
  });

  it("counts a failed judge and adjuster cost once", async () => {
    const reservationId = await reserve(0.05);
    const id = await assessment(reservationId);
    createMessage.mockResolvedValue({
      content: [{ type: "text", text: "not JSON" }], usage: { input_tokens: 9_000, output_tokens: 200 },
    });
    dispatch.mockResolvedValue({ ...adjusterReply(0.015, USAGE), text: "not JSON" });
    await expect(judge(id)).rejects.toThrow(/invalid JSON/);
    await expect(adjust(id)).rejects.toThrow(/non-JSON/);

    // 0.025 is spent, so 0.02 still fits.
    dispatch.mockResolvedValue(adjusterReply(0.015, USAGE));
    await adjust(await assessment(reservationId));

    const closed = await reconcilePilotBudget(reservationId, workspaceId, ownerId);
    expect(closed.judgeCostUsd).toBe(0);
    expect(closed.adjusterCostUsd).toBeCloseTo(0.015, 10);
    expect(closed.failedAttemptCostUsd).toBeCloseTo(0.025, 10);
    expect(closed.totalActualCostUsd).toBeCloseTo(0.04, 10);
  });

  it.each([
    ["holds", "with no usage figures", undefined, false, 0.5, 0.5, "UNRESOLVED"],
    ["settles", "after its lease was cleaned up", USAGE, true, 0.5, 0.5, "OVERAGE"],
    ["holds", "with no usage figures and a cost under the maximum", undefined, false, 0.001, 0.02, "UNRESOLVED"],
  ])("%s an adjuster charge that arrives %s", async (_does, _when, usage, expired, cost, costUsd, status) => {
    const id = await assessment(await reserve(0.05));
    dispatch.mockResolvedValue(adjusterReply(cost, usage));
    if (expired) {
      afterRequest.mockImplementationOnce(async () => {
        await prisma.pilotAdjusterReceipt.update({
          where: { assessmentGenerationId: id }, data: { status: "UNRESOLVED", leaseExpiresAt: null },
        });
        return undefined;
      });
    }
    await expect(adjust(id)).rejects.toThrow();
    await expect(prisma.pilotAdjusterReceipt.findUnique({ where: { assessmentGenerationId: id } }))
      .resolves.toMatchObject({ status, costUsd });
  });

  it.each(["judge", "adjuster"])("sends no %s request once its lease or budget has ended", async (check) => {
    for (const end of ["lease", "budget"]) {
      const reservationId = await reserve(0.1);
      const id = await assessment(reservationId);
      beforeRequest.mockImplementationOnce(async () => {
        const over = { expiresAt: new Date(0) };
        if (end === "budget") await prisma.pilotBudgetReservation.update({ where: { id: reservationId }, data: over });
        else if (check === "judge") await prisma.pilotJudgeReceipt.update({ where: { assessmentGenerationId: id }, data: { leaseExpiresAt: new Date(0) } });
        else await prisma.pilotAdjusterReceipt.update({ where: { assessmentGenerationId: id }, data: { leaseExpiresAt: new Date(0) } });
        return undefined;
      });
      await expect(check === "judge" ? judge(id) : adjust(id)).rejects.toThrow(/no longer open/);
      await expect(reconcilePilotBudget(reservationId, workspaceId, ownerId)).resolves.toMatchObject({ totalActualCostUsd: 0 });
    }
    expect(createMessage).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("sends nothing after a wait that its claim may not outlast", async () => {
    const queue = async (waitMs: number) => {
      const send = vi.fn(async () => undefined);
      const start = Date.now();
      const now = vi.spyOn(Date, "now").mockReturnValueOnce(start).mockReturnValue(start + waitMs);
      try {
        await withPilotWorkspaceProviderAuthority(ownerId, workspaceId, send).catch((error) => expect(error).toMatchObject({ status: 409, code: "PILOT_WORKSPACE_BUSY" }));
      } finally {
        now.mockRestore();
      }
      return send.mock.calls.length;
    };
    expect(await queue(101_000)).toBe(0);
    expect(await queue(99_000)).toBe(1);
  });

  it("never lowers the least a check can be settled at", async () => {
    const reservationId = await reserve(0.1);
    const { id: receiptId } = await unfinished("JUDGE", inspectionId, await assessment(reservationId), reservationId);
    await holdCheckCost(receiptId, 0.018, true);
    await holdCheckCost(receiptId, 0.012, true);
    await expect(resolve("JUDGE", receiptId, 0.015)).rejects.toThrow(/below its proven charge/);
  });

  it.each([
    ["was not settled, to an open budget", undefined, false],
    ["was settled for less, to an open budget", 0.005, false],
    ["was settled for less, to a closed budget", 0.005, true],
  ])("adds the charge of a check that %s", async (_when, settledUsd, close) => {
    const reservationId = await reserve(0.1);
    for (const kind of ["JUDGE", "ADJUSTER"] as const) {
      const { id: receiptId } = await unfinished(kind, inspectionId, await assessment(reservationId), reservationId);
      if (settledUsd) await resolve(kind, receiptId, settledUsd);
      if (close && kind === "ADJUSTER") await reconcilePilotBudget(reservationId, workspaceId, ownerId);
      const late = { kind, receiptId, reservationId, costUsd: 0.015, errorMessage: "late" };
      await recordLateCheckCost(late);
      await recordLateCheckCost(late);
      // Nobody can now enter less.
      await expect(resolve(kind, receiptId, 0.001)).rejects.toThrow(/Conflicting|not unresolved/);
    }
    const closed = await reconcilePilotBudget(reservationId, workspaceId, ownerId);
    expect(closed.failedAttemptCostUsd).toBeCloseTo(0.03, 10);
    expect(closed.totalActualCostUsd).toBeCloseTo(0.03, 10);
    expect(closed.reconciledSpentUsd).toBeCloseTo(0.03, 10);
  });

  it("does not count a successful check's charge again", async () => {
    const reservationId = await reserve(0.05);
    const id = await assessment(reservationId);
    await adjust(id);
    const receipt = await prisma.pilotAdjusterReceipt.findUniqueOrThrow({ where: { assessmentGenerationId: id } });
    await recordLateCheckCost({ kind: "ADJUSTER", receiptId: receipt.id, reservationId, costUsd: 0.03, errorMessage: "late" });
    const closed = await reconcilePilotBudget(reservationId, workspaceId, ownerId);
    expect(closed.totalActualCostUsd).toBeCloseTo(0.015, 10);
  });

  it.each(["judge", "adjuster"])("keeps a %s charge while other requests hold the workspace", async (check) => {
    const reservationId = await reserve(0.1);
    const id = await assessment(reservationId);
    let next: Promise<unknown> | undefined;
    // Another request queues behind this one and holds the workspace past Prisma's own limit.
    const queue = async () => {
      next = prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "Workspace" WHERE "id" = ${workspaceId} FOR UPDATE`;
        await new Promise((done) => setTimeout(done, 6_000));
      }, { timeout: 20_000 });
      await new Promise((done) => setTimeout(done, 300));
    };
    const reply = await createMessage();
    createMessage.mockImplementation(async () => (await queue(), reply));
    dispatch.mockImplementation(async () => (await queue(), adjusterReply(0.015, USAGE)));
    await (check === "judge" ? judge(id) : adjust(id));
    await next;
    const closed = await reconcilePilotBudget(reservationId, workspaceId, ownerId);
    expect(closed.totalActualCostUsd).toBeCloseTo(check === "judge" ? 0.01 : 0.015, 10);
    expect(closed.failedAttemptCostUsd).toBe(0);
  }, 20_000);

  it("holds a charge above the maximum without waiting for the workspace", async () => {
    const reservationId = await reserve(0.1);
    const { id: receiptId } = await unfinished("JUDGE", inspectionId, await assessment(reservationId), reservationId);
    let settling: Promise<void> | undefined;
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Workspace" WHERE "id" = ${workspaceId} FOR UPDATE`;
      settling = recordLateCheckCost({ kind: "JUDGE", receiptId, reservationId, costUsd: 0.03, errorMessage: "late" });
      await vi.waitFor(() => expect(prisma.pilotJudgeReceipt.findUnique({ where: { id: receiptId } }))
        .resolves.toMatchObject({ status: "UNRESOLVED", costUsd: 0.03 }), { timeout: 3_000 });
    }, { timeout: 10_000 });
    await settling;
    await expect(prisma.pilotJudgeReceipt.findUnique({ where: { id: receiptId } }))
      .resolves.toMatchObject({ status: "OVERAGE", costUsd: 0.03 });
  });

  it.each(["judge", "adjuster"])("records a %s charge when the lock fails after the reply", async (check) => {
    const reservationId = await reserve(0.1);
    const id = await assessment(reservationId);
    afterRequest.mockRejectedValueOnce(new Error("connection lost"));
    await expect(check === "judge" ? judge(id) : adjust(id)).rejects.toThrow(/request failed|connection lost/);
    const closed = await reconcilePilotBudget(reservationId, workspaceId, ownerId);
    expect(closed.failedAttemptCostUsd).toBeCloseTo(check === "judge" ? 0.01 : 0.015, 10);
  });

  it.each(["judge", "adjuster"])("keeps a %s charge as the request ends, before anything else can run", async (check) => {
    const reservationId = await reserve(0.1);
    const id = await assessment(reservationId);
    createMessage.mockResolvedValue({ content: [], usage: { input_tokens: 27_000, output_tokens: 600 } });
    dispatch.mockResolvedValue(adjusterReply(0.03, USAGE));
    // Whatever stops the rest of the work, the lease runs out and a person settles it.
    const settleByHand = async () => {
      const where = { where: { assessmentGenerationId: id }, data: { status: "UNRESOLVED", leaseExpiresAt: null } };
      const { id: receiptId, costUsd } = check === "judge"
        ? await prisma.pilotJudgeReceipt.update(where)
        : await prisma.pilotAdjusterReceipt.update(where);
      expect(costUsd).toBeCloseTo(0.03, 10);
      const kind = check === "judge" ? "JUDGE" : "ADJUSTER";
      await expect(resolve(kind, receiptId, 0.001)).rejects.toThrow(/below its proven charge/);
      await expect(resolve(kind, receiptId, 0.03)).resolves.toMatchObject({ status: "OVERAGE" });
    };
    let settled: Promise<void> | undefined;
    afterRequest.mockImplementationOnce(async () => {
      settled = settleByHand();
      await settled;
      return undefined;
    });
    await expect(check === "judge" ? judge(id) : adjust(id)).rejects.toThrow();
    await settled;
    const closed = await reconcilePilotBudget(reservationId, workspaceId, ownerId);
    expect(closed.failedAttemptCostUsd).toBeCloseTo(0.03, 10);
    expect(closed.totalActualCostUsd).toBeCloseTo(0.03, 10);
  });

  it("holds the maximum when a reply has no output count or no content", async () => {
    const reservationId = await reserve(0.1);
    const id = await assessment(reservationId);
    dispatch.mockResolvedValue(adjusterReply(0.001, { inputTokens: 10, outputTokens: 0 }));
    await expect(adjust(id)).rejects.toThrow(/usage evidence/);
    await expect(prisma.pilotAdjusterReceipt.findUnique({ where: { assessmentGenerationId: id } }))
      .resolves.toMatchObject({ status: "UNRESOLVED", costUsd: 0.02 });
    createMessage.mockResolvedValue({ usage: { input_tokens: 9_000, output_tokens: 200 } });
    await expect(judge(id)).rejects.toThrow(/invalid JSON/);
    await expect(prisma.pilotJudgeReceipt.findUnique({ where: { assessmentGenerationId: id } }))
      .resolves.toMatchObject({ status: "FAILED", costUsd: expect.closeTo(0.01, 10) });
  });

  describe("when the inspection is deleted", () => {
    let userId = "";
    let jobId = "";

    beforeEach(async () => {
      userId = (await prisma.user.create({ data: { email: `${S}-${run}-author@test.local` } })).id;
      jobId = (await prisma.inspection.create({
        data: { inspectionNumber: `${S}-${run}-job`, propertyAddress: "1 St", propertyPostcode: "4000", userId, workspaceId },
      })).id;
      getServerSession.mockResolvedValue({ user: { id: userId } });
    });
    afterEach(() => prisma.user.deleteMany({ where: { id: userId } }));

    const request = (path: string, method: string, body?: object) =>
      new NextRequest(`http://localhost${path}`, {
        method,
        body: body && JSON.stringify(body),
        headers: {
          "content-type": "application/json", host: "localhost", origin: "http://localhost",
          "idempotency-key": `${S}-delete-${run}`,
        },
      });
    const assessmentData = (reservationId: string) => ({
      inspectionId: jobId, workspaceId, assessmentType: "MOULD", latencyMs: 1, costEstimateUsd: 0,
      reportSections: [], scopeItems: [], estimateLines: [], citations: [],
      pilotArtefactPayload: PAYLOAD, pilotBudgetReservationId: reservationId,
    });
    const assess = async (reservationId: string) => (await prisma.assessmentGeneration.create({
      data: assessmentData(reservationId),
    })).id;
    const ways: [string, () => Promise<Response>][] = [
      ["by itself", () => deleteOne(request(`/api/inspections/${jobId}`, "DELETE"), { params: Promise.resolve({ id: jobId }) })],
      ["with others", () => deleteMany(request("/api/inspections/bulk-delete", "DELETE", { ids: [jobId] }))],
      ["with its author's account", () => deleteAccount(request("/api/account/delete", "POST", { confirmation: "DELETE MY ACCOUNT" }))],
    ];

    it.each(ways)("%s, keeps what its checks cost", async (_way, remove) => {
      const reservationId = await reserve(0.1);
      const id = await assess(reservationId);
      const inFlight = await assess(reservationId);
      await judgePilotAssessment({
        actorUserId: ownerId, workspaceId, inspectionId: jobId, assessmentGenerationId: id, assessmentSha256,
        idempotencyKey: `judge-${id}`,
      });
      await runAdjusterAgent(jobId, { actorUserId: ownerId, workspaceId, assessmentGenerationId: id, assessmentSha256 });
      // One unfinished request, held at its maximum, and one failure already counted.
      const { id: receiptId } = await unfinished("JUDGE", jobId, inFlight, reservationId);
      await prisma.pilotAdjusterReceipt.create({
        data: {
          workspaceId, reservationId, inspectionId: jobId, assessmentGenerationId: inFlight, assessmentSha256,
          status: "FAILED", authorisedMaxCostUsd: 0.02, costUsd: 0.005,
        },
      });
      await prisma.pilotBudgetReservation.update({ where: { id: reservationId }, data: { failedAttemptCostUsd: 0.005 } });

      expect((await remove()).status).toBe(200);
      await expect(prisma.inspection.count({ where: { id: jobId } })).resolves.toBe(0);
      // The unfinished one still holds its maximum and keeps the budget open.
      const budget = await prisma.pilotBudgetReservation.findUniqueOrThrow({
        where: { id: reservationId }, include: PILOT_COMMITTED_ROWS,
      });
      expect(pilotCommittedUsd(budget)).toBeCloseTo(0.01 + 0.015 + 0.02 + 0.005, 10);
      await expect(reconcilePilotBudget(reservationId, workspaceId, ownerId)).rejects.toThrow(/unresolved/);

      // It is settled as before, here for more than its maximum.
      await expect(resolve("JUDGE", receiptId, 0.03))
        .resolves.toMatchObject({ receiptId, status: "OVERAGE" });
      const closed = await reconcilePilotBudget(reservationId, workspaceId, ownerId);
      expect(closed.totalActualCostUsd).toBeCloseTo(0.01 + 0.015 + 0.03 + 0.005, 10);
    });

    it.each(["judge", "adjuster"])("records a %s charge that arrives after it", async (check) => {
      const reservationId = await reserve(0.1);
      const id = await assess(reservationId);
      const binding = { actorUserId: ownerId, workspaceId, assessmentGenerationId: id, assessmentSha256 };
      // The request holds the workspace, so the deletion queues behind it and
      // goes before the reply is recorded.
      let deleted: Promise<Response> | undefined;
      const deleteNext = async () => {
        deleted = ways[0][1]();
        await vi.waitFor(async () => {
          const [{ queued }] = await prisma.$queryRaw<{ queued: boolean }[]>`
            SELECT EXISTS (SELECT 1 FROM pg_locks WHERE NOT granted) AS queued`;
          expect(queued).toBe(true);
        }, { timeout: 4_000 });
      };
      createMessage.mockImplementation(async () => {
        await deleteNext();
        return { content: [{ type: "text", text: "not JSON" }], usage: { input_tokens: 27_000, output_tokens: 600 } };
      });
      dispatch.mockImplementation(async () => {
        await deleteNext();
        return adjusterReply(0.03, USAGE);
      });
      await expect(check === "judge"
        ? judgePilotAssessment({ ...binding, inspectionId: jobId, idempotencyKey: `judge-${id}` })
        : runAdjusterAgent(jobId, binding)).rejects.toThrow();
      expect((await deleted!).status).toBe(200);

      const closed = await reconcilePilotBudget(reservationId, workspaceId, ownerId);
      // The reply may still be recorded first, and then it is a failed check.
      expect(closed.generationCostUsd + closed.failedAttemptCostUsd).toBeCloseTo(0.03, 10);
      expect(closed.totalActualCostUsd).toBeCloseTo(0.03, 10);
    });

    it.each(["JUDGE", "ADJUSTER"] as const)("adds the rest of a %s charge to a closed budget", async (kind) => {
      const reservationId = await reserve(0.1);
      const { id: receiptId } = await unfinished(kind, jobId, await assess(reservationId), reservationId);
      expect((await ways[0][1]()).status).toBe(200);
      await resolve(kind, receiptId, 0.005);
      await reconcilePilotBudget(reservationId, workspaceId, ownerId);

      await recordLateCheckCost({ kind, receiptId, reservationId, costUsd: 0.03, errorMessage: "late" });
      const closed = await reconcilePilotBudget(reservationId, workspaceId, ownerId);
      expect(closed.generationCostUsd).toBeCloseTo(0.03, 10);
      expect(closed.totalActualCostUsd).toBeCloseTo(0.03, 10);
      expect(closed.reconciledSpentUsd).toBeCloseTo(0.03, 10);
    });

    it.each(["JUDGE", "ADJUSTER"] as const)("adds the rest of a %s charge that was settled before it", async (kind) => {
      const reservationId = await reserve(0.1);
      const { id: receiptId } = await unfinished(kind, jobId, await assess(reservationId), reservationId);
      await resolve(kind, receiptId, 0.005);
      expect((await ways[0][1]()).status).toBe(200);
      const committed = async () => pilotCommittedUsd(await prisma.pilotBudgetReservation.findUniqueOrThrow({
        where: { id: reservationId }, include: PILOT_COMMITTED_ROWS,
      }));
      await expect(committed()).resolves.toBeCloseTo(0.005, 10);
      // The same answer again is still accepted.
      await expect(resolve(kind, receiptId, 0.005)).resolves.toMatchObject({ status: "FAILED" });

      await recordLateCheckCost({ kind, receiptId, reservationId, costUsd: 0.015, errorMessage: "late" });
      await expect(committed()).resolves.toBeCloseTo(0.015, 10);
      const closed = await reconcilePilotBudget(reservationId, workspaceId, ownerId);
      expect(closed.totalActualCostUsd).toBeCloseTo(0.015, 10);
    });

    it.each(["judge", "adjuster"])("sends no %s request once the job is gone", async (check) => {
      const reservationId = await reserve(0.1);
      const id = await assess(reservationId);
      const binding = { actorUserId: ownerId, workspaceId, assessmentGenerationId: id, assessmentSha256 };
      // The deletion takes the workspace between the claim and the request.
      beforeRequest.mockImplementationOnce(async () => {
        expect((await ways[0][1]()).status).toBe(200);
        return undefined;
      });
      await expect(check === "judge"
        ? judgePilotAssessment({ ...binding, inspectionId: jobId, idempotencyKey: `judge-${id}` })
        : runAdjusterAgent(jobId, binding)).rejects.toThrow(/no longer open/);
      expect(createMessage).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();
      // Nothing was sent, so nothing is held and nobody has to settle it.
      await expect(reconcilePilotBudget(reservationId, workspaceId, ownerId)).resolves.toMatchObject({ totalActualCostUsd: 0 });
    });

    it.each([
      ["judge", true], ["judge", false], ["adjuster", true], ["adjuster", false],
    ])("ends a %s check at nothing when access ends before its request (job deleted: %s)", async (check, isDeleted) => {
      const reservationId = await reserve(0.1);
      const id = await assess(reservationId);
      const binding = { actorUserId: ownerId, workspaceId, assessmentGenerationId: id, assessmentSha256 };
      const setSandbox = (pilotSandboxEnabled: boolean) =>
        prisma.workspace.update({ where: { id: workspaceId }, data: { pilotSandboxEnabled } });
      const run = () => (check === "judge"
        ? judgePilotAssessment({ ...binding, inspectionId: jobId, idempotencyKey: `judge-${id}` })
        : runAdjusterAgent(jobId, binding));
      beforeRequest.mockImplementationOnce(async () => {
        if (isDeleted) expect((await ways[0][1]()).status).toBe(200);
        await setSandbox(false);
        return undefined;
      });
      try {
        await expect(run()).rejects.toMatchObject({ status: 404 });
      } finally {
        await setSandbox(true);
      }
      expect(createMessage).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();
      // Repeating a judge request gives the same answer.
      if (check === "judge" && !isDeleted) await expect(run()).rejects.toMatchObject({ status: 404 });
      await expect(reconcilePilotBudget(reservationId, workspaceId, ownerId)).resolves.toMatchObject({ totalActualCostUsd: 0 });
    });

    it("gives an ordinary job as long as it needs to delete", async () => {
      await expect(deleteKeepingPilotCosts({ id: "no-pilot-work" }, (tx) => tx.$executeRaw`SELECT pg_sleep(5.5)`)).resolves.toBeDefined();
    }, 15_000);

    it("leaves connections free while many pilot deletions wait", async () => {
      await assess(await reserve(0.1));
      await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "Workspace" WHERE "id" = ${workspaceId} FOR UPDATE`;
        const deletions = Array.from({ length: 6 }, () => ways[1][1]());
        await new Promise((done) => setTimeout(done, 500));
        const started = Date.now();
        await Promise.all([prisma.user.count(), prisma.user.count()]);
        expect(Date.now() - started).toBeLessThan(2_000);
        waitingDeletions = deletions;
      }, { timeout: 10_000 });
      expect((await Promise.all(waitingDeletions)).map((response) => response.status)).toEqual(Array(6).fill(200));
    }, 20_000);

    it.each(["JUDGE", "ADJUSTER"] as const)("keeps the least a %s check can be settled at", async (kind) => {
      const reservationId = await reserve(0.1);
      const { id: receiptId } = await unfinished(kind, jobId, await assess(reservationId), reservationId);
      await holdCheckCost(receiptId, 0.015, true);
      expect((await ways[0][1]()).status).toBe(200);
      await expect(resolve(kind, receiptId, 0.001)).rejects.toThrow(/below its proven charge/);
      // One that is proven only after the deletion counts too.
      await holdCheckCost(receiptId, 0.018, true);
      await expect(resolve(kind, receiptId, 0.016)).rejects.toThrow(/below its proven charge/);
      await expect(resolve(kind, receiptId, 0.018)).resolves.toMatchObject({ status: "FAILED" });
    });

    it("keeps one person's not-charged approval, and settles it as the right kind only", async () => {
      const reservationId = await reserve(0.1);
      const { id: receiptId } = await unfinished("JUDGE", jobId, await assess(reservationId), reservationId);
      const second = await prisma.user.create({ data: { email: `${S}-${run}-second@test.local` } });
      const evidence = { workspaceId, receiptId, outcome: "CONFIRMED_NOT_CHARGED" as const, costUsd: 0, evidenceReference: "provider ledger has no such request" };
      await expect(resolveUnresolvedPilotJudge({ ...evidence, actorUserId: ownerId })).resolves.toMatchObject({ approvalCount: 1 });
      expect((await ways[0][1]()).status).toBe(200);

      await expect(resolveUnresolvedPilotAdjuster({ ...evidence, actorUserId: ownerId })).rejects.toThrow(/not found/);
      await expect(resolveUnresolvedPilotGeneration({ ...evidence, actorUserId: ownerId })).rejects.toThrow(/not found/);
      await prisma.workspace.update({ where: { id: workspaceId }, data: { ownerId: second.id } });
      try {
        await expect(resolveUnresolvedPilotJudge({ ...evidence, actorUserId: second.id })).resolves.toMatchObject({ status: "NOT_CHARGED" });
      } finally {
        await prisma.workspace.update({ where: { id: workspaceId }, data: { ownerId } });
        await prisma.user.delete({ where: { id: second.id } });
      }
    });

    let waitingDeletions: Promise<Response>[] = [];

    /** Hold the workspace as a pilot's AI request does, then delete. */
    async function deleteWhileHeld(heldMs: number) {
      let deleted: Promise<Response> | undefined;
      let waited = false;
      await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "Workspace" WHERE "id" = ${workspaceId} FOR UPDATE`;
        deleted = ways[0][1]();
        waited = await Promise.race([
          deleted.then(() => false),
          new Promise<true>((resolve) => setTimeout(() => resolve(true), heldMs)),
        ]);
      }, { timeout: 20_000 });
      expect((await deleted!).status).toBe(200);
      return waited;
    }

    it("waits out a pilot request that holds the workspace", async () => {
      await assess(await reserve(0.1));
      await expect(deleteWhileHeld(6_000)).resolves.toBe(true);
    }, 20_000);

    it("waits while its own pilot assessment is still being written", async () => {
      const reservationId = await reserve(0.1);
      await prisma.pilotGenerationReceipt.create({
        data: {
          workspaceId, reservationId, inspectionId: jobId, assessmentType: "MOULD", inputSha256: "x",
          idempotencyKey: `writing-${run}`, authorisedMaxCostUsd: 0.02, costUsd: 0.02,
        },
      });
      await expect(deleteWhileHeld(1_000)).resolves.toBe(true);
    }, 20_000);

    it("keeps the cost of pilot work that starts after the deletion", async () => {
      const reservationId = await reserve(0.1);
      let deleted: Promise<Response> | undefined;
      await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "Workspace" WHERE "id" = ${workspaceId} FOR UPDATE`;
        deleted = ways[0][1]();
        await new Promise((done) => setTimeout(done, 500));
        const { id } = await tx.assessmentGeneration.create({ data: assessmentData(reservationId) });
        await tx.pilotJudgeReceipt.create({ data: {
          workspaceId, reservationId, inspectionId: jobId, assessmentGenerationId: id, assessmentSha256,
          idempotencyKey: `judge-${id}`, status: "SUCCEEDED", authorisedMaxCostUsd: 0.02, costUsd: 0.01,
        } });
      }, { timeout: 10_000 });
      expect((await deleted!).status).toBe(200);
      const closed = await reconcilePilotBudget(reservationId, workspaceId, ownerId);
      expect(closed.totalActualCostUsd).toBeCloseTo(0.01, 10);
    }, 20_000);

    it("does not wait when it is not in a pilot sandbox", async () => {
      await assessment(await reserve(0.1));
      await prisma.inspection.update({ where: { id: jobId }, data: { workspaceId: null } });
      await expect(deleteWhileHeld(5_000)).resolves.toBe(false);
    }, 20_000);

    it("leaves a closed budget as it is", async () => {
      const reservationId = await reserve(0.1);
      const id = await assess(reservationId);
      await runAdjusterAgent(jobId, { actorUserId: ownerId, workspaceId, assessmentGenerationId: id, assessmentSha256 });
      const closed = await reconcilePilotBudget(reservationId, workspaceId, ownerId);
      // Another open budget in the workspace, so the closed one is looked at.
      await reserve(0.1);
      expect((await ways[0][1]()).status).toBe(200);
      await expect(reconcilePilotBudget(reservationId, workspaceId, ownerId)).resolves.toEqual(closed);
    });
  });
});
