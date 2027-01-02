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
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "@prisma/client";
import { Pool } from "pg";

const getServerSession = vi.hoisted(() => vi.fn());
vi.mock("next-auth", () => ({ getServerSession }));

import { NextRequest } from "next/server";
import { GET as listWorkflows } from "@/app/api/agents/workflows/route";
import { ZohoClient } from "@/lib/integrations/zoho/client";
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

  it("a report made for one business is not linked from the next one its creator joins", async () => {
    const next = await prisma.user.create({ data: { email: `${S}-next@test.local`, role: "MANAGER" } });
    const nextOrg = await prisma.organization.create({ data: { name: `${S}-next`, ownerId: next.id } });
    const makeReport = (createdAt: Date) => prisma.report.create({
      data: {
        title: `${S}-report`, clientName: "Client", propertyAddress: "1 St", hazardType: "WATER",
        insuranceType: "Building", userId: ids.tech, createdAt,
      },
    });
    const inside = await makeReport(day(15));
    const after = await makeReport(day(25));
    const moveTo = (organizationId: string | null, role: "MANAGER" | "USER") =>
      prisma.user.update({ where: { id: ids.tech }, data: { organizationId, role } });
    const linkable = async (userId: string, reportId: string) => {
      const before = (await assertReportLinkable(session(userId), reportId)).ok;
      expect(await prisma.$transaction((tx) => reportLinkableInTx(tx, userId, reportId))).toBe(before);
      return before;
    };
    try {
      await prisma.user.update({ where: { id: next.id }, data: { organizationId: nextOrg.id } });
      await moveTo(nextOrg.id, "MANAGER");
      expect(await linkable(ids.tech, inside.id)).toBe(false);
      expect(await linkable(next.id, inside.id)).toBe(false);
      expect(await linkable(ids.tech, after.id)).toBe(true);
      expect(await linkable(next.id, after.id)).toBe(true);

      // Back in the first business, its managers can link it again.
      await moveTo(ids.org, "USER");
      expect(await linkable(ids.owner, inside.id)).toBe(true);
      expect(await linkable(next.id, inside.id)).toBe(false);
    } finally {
      await moveTo(null, "USER");
      await prisma.report.deleteMany({ where: { id: { in: [inside.id, after.id] } } });
      await prisma.user.update({ where: { id: next.id }, data: { organizationId: null } });
      await prisma.organization.delete({ where: { id: nextOrg.id } });
      await prisma.user.delete({ where: { id: next.id } });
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
      const match = await prisma.$transaction(async (tx) =>
        matchClientForReport(tx, await ownRecords(ids.tech, tx), { name: "Client", email, phone: "0400 000 000", address: "" }),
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

  it("the stuck-task count leaves out a workflow kept by the business", async () => {
    const workflow = (createdAt: Date) =>
      prisma.agentWorkflow.create({
        data: {
          name: S,
          userId: ids.tech,
          taskGraph: "{}",
          status: "RUNNING",
          totalTasks: 1,
          createdAt,
          tasks: {
            create: {
              agentSlug: "classification",
              taskType: "classify",
              displayName: "classify",
              input: "{}",
              status: "RUNNING",
            },
          },
        },
      });
    const definition = await prisma.agentDefinition.findUnique({
      where: { slug: "classification" },
      select: { id: true },
    });
    if (!definition) await (await import("@/lib/agents")).syncToDatabase();
    try {
      await workflow(day(15));
      await workflow(day(25));
      getServerSession.mockResolvedValue(session(ids.tech));
      const res = await listWorkflows(
        new NextRequest("http://localhost/api/agents/workflows"),
      );
      const body = await res.json();
      expect(body.workflows).toHaveLength(1);
      expect(body.expiredLeaseTasks).toBe(1);
    } finally {
      await prisma.agentWorkflow.deleteMany({ where: { name: S } });
    }
  });

  it("a Zoho sync leaves the saved link to a client kept by the business", async () => {
    const email = `${S}-zoho@test.local`;
    const client = await prisma.client.create({
      data: { name: "Kept", email, userId: ids.tech, createdAt: day(15) },
    });
    const integration = await prisma.integration.create({
      data: {
        userId: ids.tech,
        provider: "ZOHO",
        name: "Zoho CRM",
        icon: "/integrations/zoho-logo.svg",
        status: "CONNECTED",
        tenantId: "https://www.zohoapis.com.au",
        companyId: "AU",
        tokenExpiresAt: new Date("2099-01-01T00:00:00.000Z"),
      },
    });
    try {
      await prisma.externalClient.create({
        data: {
          integrationId: integration.id,
          externalId: "contact:1",
          name: "Kept",
          email,
          contactId: client.id,
          rawData: {},
        },
      });
      const zoho = new ZohoClient(integration.id);
      vi.spyOn(zoho, "fetchClients").mockResolvedValue([
        { externalId: "contact:1", name: "Changed in Zoho", email },
      ]);
      await zoho.syncClients();
      const link = await prisma.externalClient.findFirstOrThrow({
        where: { integrationId: integration.id },
      });
      expect(link.contactId).toBe(client.id);
      const after = await prisma.client.findUniqueOrThrow({ where: { id: client.id } });
      expect(after.name).toBe("Kept");
    } finally {
      await prisma.integration.delete({ where: { id: integration.id } });
      await prisma.client.delete({ where: { id: client.id } });
    }
  });
});
