/**
 * A pilot assessment's claim on its budget, on a real database: who may use it,
 * what it holds and how it ends. Only the AI request is replaced.
 *
 * Runs only when DATABASE_URL is set, as in CI.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/prisma";
import { generateAssessment } from "@/lib/assessments/generate";
import {
  claimPilotGeneration,
  keepPilotGenerationCost,
  linkPilotGeneration,
  markPilotGenerationUnresolved,
  reconcilePilotBudget,
  releasePilotGeneration,
  requireOpenPilotGeneration,
  reservePilotBudget,
  resolveUnresolvedPilotGeneration,
  withPilotWorkspaceProviderAuthority,
} from "@/lib/pilot-tester/budget-contract";

const sendRequest = vi.hoisted(() => vi.fn());
vi.mock("@/lib/assessments/registry", () => ({
  getDomainPlugin: () => ({
    generate: async () => ({
      ok: true,
      data: {
        report: { sections: [] }, scope: { items: [] }, estimate: { lines: [] }, citations: [],
        meta: { modelUsed: null, latencyMs: 1, costEstimateUsd: null, workspaceId: null },
      },
    }),
  }),
}));
vi.mock("@/lib/assessments/ai-prose", () => ({
  resolveProseKey: async () => ({ workspaceId: "ws", apiKey: "test" }),
  enhanceReportProse: async (args: { beforeRequest: () => Promise<number> }) => {
    await args.beforeRequest();
    return sendRequest(args);
  },
}));

const HAS_DB = !!process.env.DATABASE_URL;
const S = `pilot-claim-${Date.now().toString(36)}`;

describe.skipIf(!HAS_DB)("a pilot assessment when its author is removed", () => {
  const P = `${S}-pilot`;
  let ownerId = "";
  let userId = "";
  let workspaceId = "";
  let roleId = "";
  let inspectionId = "";
  let pilotBudgetReservationId = "";

  beforeAll(async () => {
    ownerId = (await prisma.user.create({ data: { email: `${P}-owner@test.local` } })).id;
    userId = (await prisma.user.create({ data: { email: `${P}@test.local` } })).id;
    workspaceId = (await prisma.workspace.create({
      data: { name: P, slug: P, ownerId, status: "READY", pilotSandboxEnabled: true, aiDailyBudgetUsd: 5 },
    })).id;
    const permission = await prisma.permission.upsert({
      where: { key: "workspace.settings" },
      create: { key: "workspace.settings", category: "workspace" },
      update: {},
    });
    roleId = (await prisma.workspaceRole.create({
      data: { workspaceId, name: P, permissions: { create: { permissionId: permission.id } } },
    })).id;
    inspectionId = (await prisma.inspection.create({
      data: { inspectionNumber: P, propertyAddress: "1 St", propertyPostcode: "4000", userId, workspaceId },
    })).id;
    pilotBudgetReservationId = (await reservePilotBudget({
      actorUserId: ownerId, workspaceId, runId: P, companyKey: "company", jobKey: "job",
      idempotencyKey: `${P}-key`, ceilingUsd: 1,
    })).reservationId;
  });

  afterAll(async () => {
    await prisma.inspection.deleteMany({ where: { id: inspectionId } });
    await prisma.workspace.deleteMany({ where: { id: workspaceId } });
    await prisma.user.deleteMany({ where: { id: { in: [userId, ownerId] } } });
  });

  it.each([
    ["saves it with its receipt while they are a member", true, false],
    ["saves nothing when they are removed during the request", true, true],
    ["saves nothing when they are removed before a save with no AI", false, true],
  ])("%s", async (name, enhanceWithAi, removed) => {
    await prisma.workspaceMember.deleteMany({ where: { workspaceId } });
    await prisma.workspaceMember.create({
      data: { workspaceId, userId, status: "ACTIVE", roleBindings: { create: { roleId } } },
    });
    await prisma.assessmentGeneration.deleteMany({ where: { inspectionId } });
    const claimed = await claimPilotGeneration({
      actorUserId: userId, workspaceId, reservationId: pilotBudgetReservationId, inspectionId,
      assessmentType: name, inputSha256: "a".repeat(64), idempotencyKey: `${P}-${name}`, authorisedMaxCostUsd: 0.02,
    });
    if (claimed.kind !== "claim") throw new Error("expected a new claim");
    const { receiptId } = claimed;

    // The removal waits for the request's lock, so it lands just after it.
    const remove = async () => {
      if (removed) await prisma.workspaceMember.deleteMany({ where: { workspaceId, userId } });
    };
    let removal: Promise<void> | undefined;
    sendRequest.mockImplementation(async () => {
      removal = remove();
      return { sections: [], modelUsed: "test", latencyMs: 1, costUsd: 0.01 };
    });
    if (!enhanceWithAi) await remove();

    const result = generateAssessment({
      inspectionId, domain: "WATER", workspaceId, userId, enhanceWithAi, pilotBudgetReservationId,
      pilot: {
        withAuthority: async (operation) => {
          await removal;
          return withPilotWorkspaceProviderAuthority(userId, workspaceId, operation);
        },
        beforeRequest: (tx) => requireOpenPilotGeneration(tx, { receiptId, workspaceId }),
        requestStarting: () => undefined,
        costKnown: async () => undefined,
        onSave: (tx, assessmentGenerationId) =>
          linkPilotGeneration(tx, { receiptId, workspaceId, assessmentGenerationId }),
      },
    });
    if (removed) await expect(result).rejects.toMatchObject({ code: "PILOT_SANDBOX_NOT_FOUND" });
    else await expect(result).resolves.toMatchObject({ ok: true });

    const saved = await prisma.assessmentGeneration.findMany({
      where: { inspectionId }, select: { id: true, pilotArtefactPayload: true },
    });
    expect(saved).toHaveLength(removed ? 0 : 1);
    if (!removed) expect(saved[0].pilotArtefactPayload).toMatchObject({ assessmentGenerationId: saved[0].id });
    await expect(prisma.pilotGenerationReceipt.findUniqueOrThrow({ where: { id: receiptId } }))
      .resolves.toMatchObject({ status: "PENDING", assessmentGenerationId: saved[0]?.id ?? null });
  });

  it("keeps no assessment and settles at the known charge when the save fails", async () => {
    await prisma.assessmentGeneration.deleteMany({ where: { inspectionId } });
    const claimed = await claimPilotGeneration({
      actorUserId: ownerId, workspaceId, reservationId: pilotBudgetReservationId, inspectionId,
      assessmentType: "failed save", inputSha256: "a".repeat(64), idempotencyKey: `${P}-failed-save`, authorisedMaxCostUsd: 0.02,
    });
    if (claimed.kind !== "claim") throw new Error("expected a new claim");
    const { receiptId } = claimed;
    await expect(generateAssessment({
      inspectionId, domain: "WATER", workspaceId, userId: ownerId, pilotBudgetReservationId,
      pilot: {
        withAuthority: (operation) => withPilotWorkspaceProviderAuthority(ownerId, workspaceId, operation),
        beforeRequest: (tx) => requireOpenPilotGeneration(tx, { receiptId, workspaceId }),
        requestStarting: () => undefined,
        costKnown: async () => undefined,
        onSave: async () => { throw new Error("connection lost"); },
      },
    })).resolves.toMatchObject({ ok: false, code: "PERSISTENCE_FAILED" });
    await expect(prisma.assessmentGeneration.count({ where: { inspectionId } })).resolves.toBe(0);

    const receipt = () => prisma.pilotGenerationReceipt.findUniqueOrThrow({ where: { id: receiptId } });
    const settle = (costUsd: number) => resolveUnresolvedPilotGeneration({
      workspaceId, receiptId, actorUserId: ownerId, outcome: "CHARGED", costUsd, evidenceReference: "provider-ledger:one-section",
    });
    // While the charge is unknown the maximum is held.
    await markPilotGenerationUnresolved({ receiptId, workspaceId, errorMessage: "not saved" });
    await expect(receipt()).resolves.toMatchObject({ status: "UNRESOLVED", costUsd: 0.02 });
    // Once part of it is proven, that is the least anyone can enter.
    await markPilotGenerationUnresolved({ receiptId, workspaceId, errorMessage: "not saved", costUsd: 0.015, uncertainUsd: 0.01 });
    await expect(receipt()).resolves.toMatchObject({ status: "UNRESOLVED", costUsd: expect.closeTo(0.025, 10) });
    await expect(settle(0.01)).rejects.toThrow(/below its proven charge/);
    await expect(resolveUnresolvedPilotGeneration({
      workspaceId, receiptId, actorUserId: ownerId, outcome: "CONFIRMED_NOT_CHARGED", costUsd: 0,
      evidenceReference: "provider-ledger:no-event",
    })).rejects.toThrow(/below its proven charge/);
    // A repeat that knows less does not lower that.
    await markPilotGenerationUnresolved({ receiptId, workspaceId, errorMessage: "not saved", costUsd: 0.001, uncertainUsd: 0.01 });
    await expect(settle(0.01)).rejects.toThrow(/below its proven charge/);
    // Once all of it is known, it is settled.
    await markPilotGenerationUnresolved({ receiptId, workspaceId, errorMessage: "not saved", costUsd: 0.09 });
    await expect(settle(0.01)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(receipt()).resolves.toMatchObject({ status: "OVERAGE", costUsd: 0.09 });
  });

  describe("whose job stalls", () => {
    let run = 0;
    async function claim() {
      run += 1;
      const { reservationId } = await reservePilotBudget({
        actorUserId: ownerId, workspaceId, runId: `${P}-stall-${run}`, companyKey: "company", jobKey: "job",
        idempotencyKey: `${P}-stall-key-${run}`, ceilingUsd: 5,
      });
      const claimed = await claimPilotGeneration({
        actorUserId: ownerId, workspaceId, reservationId, inspectionId,
        assessmentType: "WATER", inputSha256: "a".repeat(64), idempotencyKey: `${P}-stall-claim-${run}`, authorisedMaxCostUsd: 0.02,
      });
      if (claimed.kind !== "claim") throw new Error("expected a new claim");
      return { receiptId: claimed.receiptId, reservationId };
    }
    const close = (reservationId: string) => reconcilePilotBudget(reservationId, workspaceId, ownerId);
    /** The lease runs out, a close is refused, and two people confirm no charge. */
    async function settleAtZero({ receiptId, reservationId }: Awaited<ReturnType<typeof claim>>) {
      await prisma.pilotGenerationReceipt.update({ where: { id: receiptId }, data: { leaseExpiresAt: new Date(0) } });
      await expect(close(reservationId)).rejects.toMatchObject({ code: "PILOT_PROVIDER_OUTCOME_UNRESOLVED" });
      for (const actorUserId of [ownerId, userId]) {
        await resolveUnresolvedPilotGeneration({
          workspaceId, receiptId, actorUserId, outcome: "CONFIRMED_NOT_CHARGED", costUsd: 0,
          evidenceReference: "provider-ledger:no-event",
        });
      }
    }
    /** `stall` is where the job stops for long enough to be settled. With
     * `isCostLost` the charge was not kept with the requests. */
    const assess = (receiptId: string, reservationId: string, stall: { beforeRequest?: () => Promise<void>; beforeSave?: () => Promise<void>; isCostLost?: boolean }) => {
      const steps = [stall.beforeRequest, stall.beforeSave];
      let costUsd: number | undefined;
      const result = generateAssessment({
        inspectionId, domain: "WATER", workspaceId, userId: ownerId, enhanceWithAi: true, pilotBudgetReservationId: reservationId,
        pilot: {
          withAuthority: async (operation) => {
            await steps.shift()?.();
            return withPilotWorkspaceProviderAuthority(ownerId, workspaceId, operation);
          },
          beforeRequest: (tx) => requireOpenPilotGeneration(tx, { receiptId, workspaceId }),
          requestStarting: () => undefined,
          costKnown: async (tx, usd, uncertainUsd) => {
            costUsd = usd;
            if (!stall.isCostLost) await keepPilotGenerationCost(tx, { receiptId, costUsd: usd, uncertainUsd });
          },
          onSave: (tx, assessmentGenerationId) => linkPilotGeneration(tx, { receiptId, workspaceId, assessmentGenerationId }),
        },
      });
      return result.catch(async (error) => {
        await markPilotGenerationUnresolved({ receiptId, workspaceId, errorMessage: "stopped", costUsd });
        throw error;
      });
    };
    const receipt = (id: string) => prisma.pilotGenerationReceipt.findUniqueOrThrow({ where: { id } });

    beforeEach(async () => {
      await prisma.pilotBudgetReservation.deleteMany({ where: { workspaceId } });
      await prisma.assessmentGeneration.deleteMany({ where: { inspectionId } });
      await prisma.workspaceMember.deleteMany({ where: { workspaceId } });
      await prisma.workspaceMember.create({
        data: { workspaceId, userId, status: "ACTIVE", roleBindings: { create: { roleId } } },
      });
      sendRequest.mockReset().mockResolvedValue({ sections: [], modelUsed: "test", latencyMs: 1, costUsd: 0.01 });
    });

    it("sends nothing once its claim was settled", async () => {
      const claimed = await claim();
      await expect(assess(claimed.receiptId, claimed.reservationId, { beforeRequest: () => settleAtZero(claimed) }))
        .rejects.toMatchObject({ code: "PILOT_GENERATION_RACE" });
      expect(sendRequest).not.toHaveBeenCalled();
      await expect(receipt(claimed.receiptId)).resolves.toMatchObject({ status: "NOT_CHARGED", costUsd: 0 });
    });

    it.each([
      ["its claim was settled early", (c: { receiptId: string }) => prisma.pilotGenerationReceipt.update({ where: { id: c.receiptId }, data: { status: "NOT_CHARGED" } })],
      ["its lease ran out", (c: { receiptId: string }) => prisma.pilotGenerationReceipt.update({ where: { id: c.receiptId }, data: { leaseExpiresAt: new Date(0) } })],
      ["its budget expired", (c: { reservationId: string }) => prisma.pilotBudgetReservation.update({ where: { id: c.reservationId }, data: { expiresAt: new Date(0) } })],
      ["its budget closed", (c: { reservationId: string }) => prisma.pilotBudgetReservation.update({ where: { id: c.reservationId }, data: { reconciledAt: new Date() } })],
    ])("sends nothing once %s", async (_why, change) => {
      const claimed = await claim();
      await expect(assess(claimed.receiptId, claimed.reservationId, { beforeRequest: async () => { await change(claimed); } }))
        .rejects.toMatchObject({ code: "PILOT_GENERATION_RACE" });
      expect(sendRequest).not.toHaveBeenCalled();
    });

    it("saves nothing but records the charge when it was settled after the request", async () => {
      const claimed = await claim();
      await expect(assess(claimed.receiptId, claimed.reservationId, { isCostLost: true, beforeSave: () => settleAtZero(claimed) }))
        .rejects.toMatchObject({ code: "PILOT_GENERATION_RACE" });
      await expect(prisma.assessmentGeneration.count({ where: { inspectionId } })).resolves.toBe(0);
      await expect(receipt(claimed.receiptId)).resolves.toMatchObject({ status: "FAILED", costUsd: 0.01, resolutionOutcome: null });
      await expect(close(claimed.reservationId)).resolves.toMatchObject({ generationCostUsd: 0.01, totalActualCostUsd: 0.01 });
    });

    it("adds the charge to a budget that closed after the request", async () => {
      const claimed = await claim();
      await expect(assess(claimed.receiptId, claimed.reservationId, {
        isCostLost: true,
        beforeSave: async () => {
          await settleAtZero(claimed);
          await expect(close(claimed.reservationId)).resolves.toMatchObject({ totalActualCostUsd: 0 });
        },
      })).rejects.toMatchObject({ code: "PILOT_GENERATION_RACE" });
      await expect(close(claimed.reservationId)).resolves.toMatchObject({
        generationCostUsd: 0.01, totalActualCostUsd: 0.01, reconciledSpentUsd: 0.01,
      });
    });

    it("keeps the charge as the requests end, before anything else can run", async () => {
      const claimed = await claim();
      sendRequest.mockResolvedValue({ sections: [], modelUsed: "test", latencyMs: 1, costUsd: 0.035, uncertainUsd: 0.005 });
      let settled: Promise<void> | undefined;
      // Whatever stops the rest of the work, the lease runs out and a person settles it.
      const settleByHand = async () => {
        await expect(receipt(claimed.receiptId)).resolves.toMatchObject({ status: "PENDING", costUsd: expect.closeTo(0.035, 10) });
        await prisma.pilotGenerationReceipt.update({ where: { id: claimed.receiptId }, data: { status: "UNRESOLVED" } });
        const settle = (costUsd: number) => resolveUnresolvedPilotGeneration({
          workspaceId, receiptId: claimed.receiptId, actorUserId: ownerId, outcome: "CHARGED", costUsd, evidenceReference: "provider-ledger:event",
        });
        await expect(settle(0.02)).rejects.toThrow(/below its proven charge/);
        await expect(settle(0.03)).resolves.toMatchObject({ status: "OVERAGE" });
      };
      await expect(assess(claimed.receiptId, claimed.reservationId, { beforeSave: () => (settled = settleByHand()) })).rejects.toThrow();
      await settled;
      await expect(close(claimed.reservationId)).resolves.toMatchObject({ generationCostUsd: expect.closeTo(0.03, 10) });
    });

    it("does not let an estimate replace a decision, but does let a proven part", async () => {
      const claimed = await claim();
      await settleAtZero(claimed);
      const late = (costUsd: number) => markPilotGenerationUnresolved({
        receiptId: claimed.receiptId, workspaceId, errorMessage: "late", costUsd, uncertainUsd: 0.004,
      });
      await late(0);
      await expect(receipt(claimed.receiptId)).resolves.toMatchObject({ status: "NOT_CHARGED", costUsd: 0 });
      await late(0.001);
      // The rest is still unknown, so it waits for a new decision.
      await expect(receipt(claimed.receiptId)).resolves.toMatchObject({
        status: "UNRESOLVED", costUsd: expect.closeTo(0.005, 10), resolutionOutcome: null, terminalAt: null,
      });
      await expect(close(claimed.reservationId)).rejects.toMatchObject({ code: "PILOT_PROVIDER_OUTCOME_UNRESOLVED" });
    });

    it.each(["request", "save"])("keeps the paid text when the %s's commit clashes", async (step) => {
      const claimed = await claim();
      const clash = Object.assign(new Error("TransactionWriteConflict"), { cause: { originalCode: "40001" } });
      const steps = step === "request" ? [clash] : [undefined, clash];
      await expect(generateAssessment({
        inspectionId, domain: "WATER", workspaceId, userId: ownerId, enhanceWithAi: true, pilotBudgetReservationId: claimed.reservationId,
        pilot: {
          // The transaction is undone, as a refused commit would.
          withAuthority: (operation) => withPilotWorkspaceProviderAuthority(ownerId, workspaceId, async (tx) => {
            const done = await operation(tx);
            const refused = steps.shift();
            if (refused) throw refused;
            return done;
          }),
          beforeRequest: (tx) => requireOpenPilotGeneration(tx, { receiptId: claimed.receiptId, workspaceId }),
          requestStarting: () => undefined,
          costKnown: (tx, costUsd, uncertainUsd) => keepPilotGenerationCost(tx, { receiptId: claimed.receiptId, costUsd, uncertainUsd }),
          onSave: (tx, assessmentGenerationId) => linkPilotGeneration(tx, { receiptId: claimed.receiptId, workspaceId, assessmentGenerationId }),
        },
      })).resolves.toMatchObject({ ok: true });
      expect(sendRequest).toHaveBeenCalledTimes(1);
      await expect(prisma.assessmentGeneration.findMany({ where: { inspectionId } })).resolves.toMatchObject([{ costEstimateUsd: 0.01 }]);
      await expect(receipt(claimed.receiptId)).resolves.toMatchObject({ response: { provenCostUsd: 0.01 } });
    });

    it("gives back a claim that sent nothing, also once its lease has ended", async () => {
      const claimed = await claim();
      await prisma.pilotGenerationReceipt.update({ where: { id: claimed.receiptId }, data: { leaseExpiresAt: new Date(0) } });
      await expect(close(claimed.reservationId)).rejects.toMatchObject({ code: "PILOT_PROVIDER_OUTCOME_UNRESOLVED" });
      await releasePilotGeneration({ receiptId: claimed.receiptId, workspaceId });
      await expect(close(claimed.reservationId)).resolves.toMatchObject({ totalActualCostUsd: 0 });
    });

    it("says how long its requests may take", async () => {
      const { receiptId } = await claim();
      const leftMs = await withPilotWorkspaceProviderAuthority(ownerId, workspaceId, (tx) =>
        requireOpenPilotGeneration(tx, { receiptId, workspaceId }));
      expect(leftMs).toBeGreaterThan(60_000);
      expect(leftMs).toBeLessThanOrEqual(120_000);
    });

    it("saves nothing against a closed budget", async () => {
      const claimed = await claim();
      await expect(assess(claimed.receiptId, claimed.reservationId, {
        beforeSave: async () => {
          await prisma.pilotBudgetReservation.update({ where: { id: claimed.reservationId }, data: { reconciledAt: new Date() } });
        },
      })).rejects.toMatchObject({ code: "PILOT_GENERATION_RACE" });
      await expect(prisma.assessmentGeneration.count({ where: { inspectionId } })).resolves.toBe(0);
    });

    /** Runs `work` while a settlement at zero holds the lock, then lets the settlement finish. */
    async function duringSettlement(receiptId: string, work: () => Promise<unknown>) {
      const gate = () => {
        let open: () => void = () => undefined;
        return { opened: new Promise<void>((resolve) => { open = resolve; }), open: () => open() };
      };
      const locked = gate();
      const finish = gate();
      const settling = prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "Workspace" WHERE "id" = ${workspaceId} FOR UPDATE`;
        locked.open();
        await finish.opened;
        await tx.pilotGenerationReceipt.update({ where: { id: receiptId }, data: { status: "NOT_CHARGED", costUsd: 0 } });
      });
      await locked.opened;
      const waiting = work();
      // Long enough for it to be waiting on the workspace lock.
      await new Promise((resolve) => setTimeout(resolve, 300));
      finish.open();
      await settling;
      await waiting;
    }

    it("waits for a settlement in progress and then sends nothing", async () => {
      const { receiptId, reservationId } = await claim();
      await duringSettlement(receiptId, () => expect(assess(receiptId, reservationId, {})).rejects.toThrow());
      expect(sendRequest).not.toHaveBeenCalled();
      await expect(receipt(receiptId)).resolves.toMatchObject({ status: "NOT_CHARGED", costUsd: 0 });
    });

    it("records a charge that waits behind a settlement", async () => {
      const { receiptId } = await claim();
      await duringSettlement(receiptId, () =>
        markPilotGenerationUnresolved({ receiptId, workspaceId, errorMessage: "stopped", costUsd: 0.09 }),
      );
      await expect(receipt(receiptId)).resolves.toMatchObject({ status: "OVERAGE", costUsd: 0.09 });
    });

    it("cannot spend the same money again after saves that failed", async () => {
      const { reservationId } = await reservePilotBudget({
        actorUserId: ownerId, workspaceId, runId: `${P}-repeat`, companyKey: "company", jobKey: "job",
        idempotencyKey: `${P}-repeat-key`, ceilingUsd: 0.05,
      });
      const pay = async (n: number) => {
        const claimed = await claimPilotGeneration({
          actorUserId: ownerId, workspaceId, reservationId, inspectionId, assessmentType: `repeat ${n}`,
          inputSha256: "a".repeat(64), idempotencyKey: `${P}-repeat-${n}`, authorisedMaxCostUsd: 0.02,
        });
        if (claimed.kind !== "claim") throw new Error("expected a new claim");
        await markPilotGenerationUnresolved({ receiptId: claimed.receiptId, workspaceId, errorMessage: "not saved", costUsd: 0.02 });
      };
      await pay(1);
      await pay(2);
      await expect(pay(3)).rejects.toMatchObject({ code: "PILOT_RESERVATION_EXCEEDED" });
    });

    it("settles at a charge that its saved assessment already counts", async () => {
      const claimed = await claim();
      await expect(assess(claimed.receiptId, claimed.reservationId, {})).resolves.toMatchObject({ ok: true });
      await markPilotGenerationUnresolved({ receiptId: claimed.receiptId, workspaceId, errorMessage: "not finished", costUsd: 0.01 });
      await expect(receipt(claimed.receiptId)).resolves.toMatchObject({ status: "FAILED", costUsd: 0.01 });
    });

    it("keeps its receipt when the save went through but was reported as failed", async () => {
      const claimed = await claim();
      await expect(assess(claimed.receiptId, claimed.reservationId, {})).resolves.toMatchObject({ ok: true });
      await releasePilotGeneration({ receiptId: claimed.receiptId, workspaceId });
      await expect(receipt(claimed.receiptId)).resolves.toMatchObject({ status: "PENDING", assessmentGenerationId: expect.any(String) });
    });
  });
});
