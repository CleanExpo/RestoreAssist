/**
 * WP-04 / audit 2026-10-06 Critical 2 — removing a team member.
 *
 * Real-database test (runs only when DATABASE_URL is set, like
 * ownership-writes.integration.test.ts). Before the fix, removal nulled the
 * member's organisationId, which (a) hid every job they made for the business
 * from the owner, because the organisation clause matches on the creator's
 * CURRENT organisation, and (b) left the ex-employee full access through the
 * unconditional `{ userId }` clause.
 *
 * The rule under test, matching getResourceTenant (lib/organization-credits):
 * a record made INSIDE the membership interval [last invite accepted, leave)
 * belongs to the business. A record made before joining or after leaving is
 * the person's own.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@prisma/client";
import { Pool } from "pg";
import { prisma } from "@/lib/prisma";
import {
  assertInspectionReadable,
  assertInspectionTenancy,
  assertReportLinkable,
  assertReportTenancy,
  reportLinkableInTx,
  resolveInspectionReach,
} from "@/lib/auth/assert-tenancy";
import { matchClientForReport } from "@/lib/clients/match-client-for-report";
import { buildWorkContext } from "@/lib/assistant/grounding";
import { detectDuplicateJob } from "@/lib/compliance/duplicate-detector";
import { ownRecords } from "@/lib/auth/own-records";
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
const S = `wp04-${Date.now().toString(36)}`;

const day = (n: number) => new Date(Date.UTC(2026, 8, n)); // September 2026
const JOINED = day(10);
const LEFT = day(20);

const ids = {
  owner: "",
  colleague: "",
  tech: "",
  ghost: "",
  org: "",
  inspGhostBefore: "",
  inspGhostAfter: "",
  inspBeforeJoin: "",
  inspInside: "",
  inspAfterLeave: "",
};

const session = (id: string) => ({ user: { id } });

describe.skipIf(!HAS_DB)("removed team member tenancy (WP-04)", () => {
  beforeAll(async () => {
    const owner = await prisma.user.create({
      data: { email: `${S}-owner@test.local`, role: "ADMIN" },
    });
    const org = await prisma.organization.create({
      data: { name: `${S}-org`, ownerId: owner.id },
    });
    await prisma.user.update({
      where: { id: owner.id },
      data: { organizationId: org.id },
    });
    const colleague = await prisma.user.create({
      data: { email: `${S}-colleague@test.local`, organizationId: org.id },
    });
    const tech = await prisma.user.create({
      data: { email: `${S}-tech@test.local`, organizationId: org.id },
    });
    // Removed with NO surviving invite (erased with an owner's account, or the
    // history is too long to trust): the join date cannot be proven.
    const ghost = await prisma.user.create({
      data: { email: `${S}-ghost@test.local` },
    });
    ids.ghost = ghost.id;
    Object.assign(ids, {
      owner: owner.id,
      colleague: colleague.id,
      tech: tech.id,
      org: org.id,
    });

    await prisma.userInvite.create({
      data: {
        token: `${S}-tok`,
        email: `${S}-tech@test.local`,
        role: "USER",
        organizationId: org.id,
        createdById: owner.id,
        expiresAt: day(30),
        usedAt: JOINED,
        acceptedUserId: tech.id,
        acceptanceProvider: "credentials",
        createdAt: day(9),
      },
    });

    const make = (suffix: string, createdAt: Date) =>
      prisma.inspection.create({
        data: {
          inspectionNumber: `${S}-${suffix}`,
          propertyAddress: "1 St",
          propertyPostcode: "4000",
          userId: tech.id,
          createdAt,
        },
      });
    ids.inspBeforeJoin = (await make("pre", day(5))).id;
    ids.inspInside = (await make("in", day(15))).id;
    ids.inspAfterLeave = (await make("post", day(25))).id;

    const makeFor = (userId: string, suffix: string, createdAt: Date) =>
      prisma.inspection.create({
        data: {
          inspectionNumber: `${S}-${suffix}`,
          propertyAddress: "1 St",
          propertyPostcode: "4000",
          userId,
          createdAt,
        },
      });
    ids.inspGhostBefore = (await makeFor(ghost.id, "gb", day(15))).id;
    ids.inspGhostAfter = (await makeFor(ghost.id, "ga", day(25))).id;
    await prisma.user.update({
      where: { id: ghost.id },
      data: { organizationLeftAt: LEFT, organizationLeftId: org.id },
    });

    // Exactly what app/api/team/members/[id]/route.ts writes on removal.
    await prisma.user.update({
      where: { id: tech.id },
      data: {
        organizationId: null,
        managedById: null,
        organizationLeftAt: LEFT,
        organizationLeftId: org.id,
      },
    });
  });

  afterAll(async () => {
    const swallow = (p: Promise<unknown>) => p.catch(() => {});
    await swallow(
      prisma.inspection.deleteMany({
        where: { inspectionNumber: { startsWith: S } },
      }),
    );
    await swallow(prisma.userInvite.deleteMany({ where: { token: `${S}-tok` } }));
    await swallow(
      prisma.user.updateMany({
        where: { id: { in: [ids.owner, ids.colleague, ids.tech, ids.ghost] } },
        data: { organizationId: null },
      }),
    );
    await swallow(prisma.organization.deleteMany({ where: { id: ids.org } }));
    await swallow(
      prisma.user.deleteMany({
        where: { id: { in: [ids.owner, ids.colleague, ids.tech, ids.ghost] } },
      }),
    );
    await prisma.$disconnect();
  });

  it("the owner can still open a job the removed member made while a member", async () => {
    const r = await assertInspectionTenancy(session(ids.owner), ids.inspInside);
    expect(r.ok).toBe(true);
  });

  it("a colleague can still read it", async () => {
    const r = await assertInspectionReadable(
      session(ids.colleague),
      ids.inspInside,
    );
    expect(r.ok).toBe(true);
  });

  it("the owner's job list still contains it, and not the member's own work", async () => {
    const reach = await resolveInspectionReach(session(ids.owner));
    if (!reach.ok) throw new Error("reach refused");
    const rows = await prisma.inspection.findMany({
      where: { ...reach.data, inspectionNumber: { startsWith: S } },
      select: { id: true },
      take: 50,
    });
    const found = rows.map((r) => r.id);
    expect(found).toContain(ids.inspInside);
    expect(found).not.toContain(ids.inspBeforeJoin);
    expect(found).not.toContain(ids.inspAfterLeave);
  });

  it("the removed member can no longer open the business's job", async () => {
    const r = await assertInspectionTenancy(session(ids.tech), ids.inspInside);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.status).toBe(404);
  });

  it("the removed member cannot read it or list it either", async () => {
    const read = await assertInspectionReadable(
      session(ids.tech),
      ids.inspInside,
    );
    expect(read.ok).toBe(false);
    const reach = await resolveInspectionReach(session(ids.tech));
    if (!reach.ok) throw new Error("reach refused");
    const rows = await prisma.inspection.findMany({
      where: { ...reach.data, inspectionNumber: { startsWith: S } },
      select: { id: true },
      take: 50,
    });
    expect(rows.map((r) => r.id)).not.toContain(ids.inspInside);
  });

  it("a creator-only query no longer deletes or finds the business's job", async () => {
    const own = await ownRecords(ids.tech);
    const rows = await prisma.inspection.findMany({
      where: { ...own, inspectionNumber: { startsWith: S } },
      select: { id: true },
      take: 50,
    });
    const found = rows.map((r) => r.id);
    expect(found).not.toContain(ids.inspInside);
    expect(found).toEqual(
      expect.arrayContaining([ids.inspBeforeJoin, ids.inspAfterLeave]),
    );
    const gone = await prisma.inspection.deleteMany({
      where: { id: ids.inspInside, ...own },
    });
    expect(gone.count).toBe(0);
  });

  it("a report made for the business stays with the business", async () => {
    const report = await prisma.report.create({
      data: {
        title: `${S}-report`,
        clientName: "Client",
        propertyAddress: "1 St",
        hazardType: "WATER",
        insuranceType: "Building",
        userId: ids.tech,
        createdAt: day(15),
      },
    });
    try {
      expect((await assertReportTenancy(session(ids.tech), report.id)).ok).toBe(false);
      expect((await assertReportTenancy(session(ids.owner), report.id)).ok).toBe(true);
      // Nor start a job from it.
      expect((await assertReportLinkable(session(ids.tech), report.id)).ok).toBe(false);
      expect(await prisma.$transaction((tx) => reportLinkableInTx(tx, ids.tech, report.id))).toBe(false);
    } finally {
      await prisma.report.delete({ where: { id: report.id } });
    }
  });

  it("the removed member keeps their own work from before joining and after leaving", async () => {
    for (const id of [ids.inspBeforeJoin, ids.inspAfterLeave]) {
      const r = await assertInspectionTenancy(session(ids.tech), id);
      expect(r.ok).toBe(true);
    }
  });

  it("the former employer cannot open the member's personal work", async () => {
    for (const id of [ids.inspBeforeJoin, ids.inspAfterLeave]) {
      const r = await assertInspectionTenancy(session(ids.owner), id);
      expect(r.ok).toBe(false);
    }
  });

  it("an unproven join date fails closed: the ex-employee loses pre-leave work, keeps later work", async () => {
    const before = await assertInspectionTenancy(
      session(ids.ghost),
      ids.inspGhostBefore,
    );
    expect(before.ok).toBe(false);
    const after = await assertInspectionTenancy(
      session(ids.ghost),
      ids.inspGhostAfter,
    );
    expect(after.ok).toBe(true);
    // And the owner does not gain it by guesswork either.
    const owner = await assertInspectionTenancy(
      session(ids.owner),
      ids.inspGhostBefore,
    );
    expect(owner.ok).toBe(false);
  });

  it("answers inside a transaction on the one connection it holds", async () => {
    const pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      max: 1,
      connectionTimeoutMillis: 2000,
    });
    const single = new PrismaClient({ adapter: new PrismaPg(pool) });
    try {
      // Nothing may go to the shared connection either.
      const shared = vi.spyOn(prisma.user, "findUnique").mockRejectedValue(new Error("shared"));
      const sharedInvites = vi.spyOn(prisma.userInvite, "findFirst").mockRejectedValue(new Error("shared"));
      const own = await single
        .$transaction((tx) => ownRecords(ids.tech, tx))
        .finally(() => {
          shared.mockRestore();
          sharedInvites.mockRestore();
        });
      expect(own.NOT?.createdAt).toEqual({ gte: JOINED, lt: LEFT });
    } finally {
      await single.$disconnect();
      await pool.end();
    }
  });

  it("a new report does not attach to or change a client kept by the business", async () => {
    const email = `${S}-client@test.local`;
    const client = await prisma.client.create({
      data: { name: "Client", email, userId: ids.tech, createdAt: day(15) },
    });
    try {
      const match = await prisma.$transaction((tx) =>
        matchClientForReport(tx, ids.tech, { name: "Client", email, phone: "0400 000 000", address: "" }),
      );
      expect(match.clientId).toBeNull();
      expect(match.warning).toBeTruthy();
      const after = await prisma.client.findUniqueOrThrow({ where: { id: client.id } });
      expect(after.phone).toBeNull();
    } finally {
      await prisma.client.delete({ where: { id: client.id } });
    }
  });

  it("the assistant reads only the jobs that are still theirs", async () => {
    const jobs = await prisma.inspection.findMany({
      where: { id: { in: [ids.inspInside, ids.inspAfterLeave] } },
      select: { id: true, inspectionNumber: true },
    });
    const number = (id: string) => jobs.find((j) => j.id === id)!.inspectionNumber;
    const context = await buildWorkContext(prisma, ids.tech);
    expect(context).toContain(number(ids.inspAfterLeave));
    expect(context).not.toContain(number(ids.inspInside));
  });

  it("the duplicate check compares a new job only with jobs that are still theirs", async () => {
    const job = (createdAt: Date, n: string) =>
      prisma.inspection.create({
        data: {
          inspectionNumber: `${S}-dup-${n}`,
          propertyAddress: "9 Same St",
          propertyPostcode: "4000",
          inspectionDate: day(25),
          userId: ids.tech,
          createdAt,
        },
        select: { id: true },
      });
    const kept = await job(day(15), "kept");
    const mine = await job(day(24), "mine");
    const current = await job(day(25), "current");
    const keptToo = await job(day(16), "kept-too");
    try {
      const { candidates } = await detectDuplicateJob(current.id);
      expect(candidates.map((c) => c.inspectionId)).toEqual([mine.id]);
      // A job the business kept is compared with the others it kept.
      const forBusiness = await detectDuplicateJob(kept.id);
      expect(forBusiness.candidates.map((c) => c.inspectionId)).toEqual([keptToo.id]);
    } finally {
      await prisma.inspection.deleteMany({
        where: { id: { in: [kept.id, mine.id, current.id, keptToo.id] } },
      });
    }
  });
});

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

  it("keeps no assessment and holds the known charge when the save fails", async () => {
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
    // Once all of it is known, it still waits: a budget only counts a settled
    // charge through its assessment, and there is none.
    await markPilotGenerationUnresolved({ receiptId, workspaceId, errorMessage: "not saved", costUsd: 0.09 });
    await expect(settle(0.01)).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(receipt()).resolves.toMatchObject({ status: "UNRESOLVED", costUsd: 0.09 });
    await expect(settle(0.09)).resolves.toMatchObject({ status: "OVERAGE" });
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
      await expect(receipt(claimed.receiptId)).resolves.toMatchObject({ status: "FAILED", costUsd: 0.001 });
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
