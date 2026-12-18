/**
 * RA-9200: the completeness inbox and the home page's money rule, through the
 * real routes on a real throwaway database (runs only when DATABASE_URL is set,
 * like the *.integration.test.ts files).
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { mockSession } = vi.hoisted(() => ({ mockSession: vi.fn() }));
vi.mock("next-auth", () => ({ getServerSession: mockSession }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));

import { prisma } from "@/lib/prisma";
import { GET as inboxRoute } from "@/app/api/operations/completeness-inbox/route";
import { GET as homeCountsRoute } from "@/app/api/dashboard/home-counts/route";
import { GET as invoicesRoute } from "@/app/api/invoices/route";
import { evaluateCompletenessForClaimType } from "@/lib/completeness/claim-type-pack";
import { daysSince } from "@/lib/completeness/inbox-ageing";
import { loadClaimContext } from "@/lib/margot/claim-context";
import {
  HOME_SEED_ATTENTION_ADDRESS,
  addJobFacts,
  seedHomePage,
  type HomeSeed,
} from "@/tests/helpers/seed-home-page";

const HAS_DB = !!process.env.DATABASE_URL;
const RUN = `inbox-${Date.now().toString(36)}`;

type Person = { id: string; email: string };

async function as(
  person: Person,
  route: (request: NextRequest) => Promise<Response>,
  path: string,
) {
  mockSession.mockResolvedValue({
    user: { id: person.id, email: person.email },
  });
  const res = await route(new NextRequest(`http://localhost${path}`));
  return { status: res.status, json: await res.json() };
}
const inbox = (person: Person) =>
  as(person, inboxRoute, "/api/operations/completeness-inbox");

/** How many statements a call sends to the database. */
async function statements(run: () => Promise<unknown>): Promise<number> {
  const sent = vi.spyOn(globalThis.pgPool!, "query");
  try {
    await run();
    return sent.mock.calls.length;
  } finally {
    sent.mockRestore();
  }
}

/** One owner on their own business with `count` jobs, the last one oldest. */
async function business(key: string, count: number, missing: number[]) {
  const email = `${RUN}-${key}@home-seed.test`;
  const owner = await prisma.user.create({
    data: { email, role: "ADMIN" },
    select: { id: true },
  });
  const org = await prisma.organization.create({
    data: { name: `${RUN}-${key}`, ownerId: owner.id },
    select: { id: true },
  });
  await prisma.user.update({
    where: { id: owner.id },
    data: { organizationId: org.id },
  });
  const client = await prisma.client.create({
    data: { name: "Jordan Example", email, userId: owner.id },
    select: { id: true },
  });
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const address = `${i + 1} Example Street, Brisbane QLD 4000`;
    const report = await prisma.report.create({
      data: {
        userId: owner.id,
        title: address,
        clientName: "Jordan Example",
        propertyAddress: address,
        hazardType: "water",
        insuranceType: "home",
        incidentDate: new Date("2026-10-01T00:00:00Z"),
      },
      select: { id: true },
    });
    const job = await prisma.inspection.create({
      data: {
        inspectionNumber: `${RUN}-${key}-${i}`,
        propertyAddress: address,
        propertyPostcode: "4000",
        claimType: "WATER",
        userId: owner.id,
        reportId: report.id,
      },
      select: { id: true },
    });
    if (!missing.includes(i)) {
      await addJobFacts(prisma, { inspectionId: job.id, clientId: client.id });
    }
    await touched(job.id, i);
    ids.push(job.id);
  }
  return { owner: { id: owner.id, email }, clientId: client.id, ids };
}

/** Prisma stamps updatedAt itself, so the age is written directly. */
async function touched(jobId: string, daysAgo: number) {
  const when = new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000);
  await prisma.$executeRaw`UPDATE "Inspection" SET "updatedAt" = ${when} WHERE "id" = ${jobId}`;
}

/**
 * What the inbox said about one job when it asked for each job on its own
 * (base e276b2fcd99e). Kept as the yardstick for the set-based load.
 */
async function oneByOne(inspectionId: string) {
  const job = await prisma.inspection.findUniqueOrThrow({
    where: { id: inspectionId },
    include: { report: { select: { incidentDate: true } } },
  });
  const context = await loadClaimContext(prisma, { inspectionId });
  const wdc = await prisma.waterDamageClassification.findUnique({
    where: { inspectionId },
  });
  const pack = evaluateCompletenessForClaimType(job.claimType, {
    hasClient: Boolean(job.clientId),
    hasCategoryClass: Boolean(wdc?.waterCategory && wdc?.damageClass),
    hasIncidentDate: Boolean(job.report?.incidentDate),
    hasBaseline: context!.baselineCaptured,
    hasMonitoringPoint: context!.monitoringPointCount > 0,
    photoCount: await prisma.inspectionPhoto.count({ where: { inspectionId } }),
  });
  if (pack.blocking.length === 0) return null;
  return {
    inspectionId: job.id,
    inspectionNumber: job.inspectionNumber,
    propertyAddress: job.propertyAddress,
    status: job.status,
    completionPercent: pack.completionPercent,
    blocking: pack.blocking,
    createdAt: job.createdAt.toISOString(),
    updatedAt: job.updatedAt.toISOString(),
    daysIdle: daysSince(job.updatedAt),
  };
}

afterEach(() => vi.restoreAllMocks());

describe.skipIf(!HAS_DB)("completeness inbox on a real database", () => {
  it("gives every job the result it had when each was read on its own", async () => {
    const { owner, clientId, ids } = await business("mixed", 9, [0, 1, 2, 3]);
    // 0 nothing recorded. 1 only a customer. 2 fire job, no customer.
    await prisma.inspection.update({ where: { id: ids[1] }, data: { clientId } });
    await prisma.inspection.update({ where: { id: ids[2] }, data: { claimType: "FIRE" } });
    // 3 its only baseline reading was struck out.
    await addJobFacts(prisma, { inspectionId: ids[3], clientId });
    await prisma.moistureReading.updateMany({
      where: { inspectionId: ids[3] },
      data: { invalidatedAt: new Date() },
    });
    // 4 half a classification. 5 no date of loss. 6 has photos and a monitoring point.
    await prisma.waterDamageClassification.update({
      where: { inspectionId: ids[4] },
      data: { damageClass: null },
    });
    await prisma.inspection.update({ where: { id: ids[5] }, data: { reportId: null } });
    await prisma.waterDamageClassification.delete({ where: { inspectionId: ids[6] } });
    await prisma.moistureReading.create({
      data: {
        inspectionId: ids[6],
        location: "Hall",
        surfaceType: "timber",
        moistureLevel: 14,
        depth: "Surface",
        isMonitoringPoint: true,
      },
    });
    await prisma.inspectionPhoto.createMany({
      data: Array.from({ length: 5 }, (_, i) => ({
        inspectionId: ids[6],
        url: `https://example.test/${i}.jpg`,
      })),
    });
    // 7 is finished, so it is not the inbox's business. 8 is complete.
    await prisma.inspection.update({ where: { id: ids[7] }, data: { status: "CLOSED", clientId: null } });
    for (const [i, id] of ids.entries()) await touched(id, i);

    const { status, json } = await inbox(owner);
    expect(status).toBe(200);
    const expected = [];
    for (const id of ids.slice(0, 7)) expected.push(await oneByOne(id));
    expect(expected).not.toContain(null);
    expect(await oneByOne(ids[8])).toBeNull();
    // Same jobs, same order, same words.
    expect(json.data).toEqual(expected);
    expect(json).toMatchObject({ checked: 8, totalActive: 8, skipped: 0 });
  }, 240_000);

  it("says it checked 50 of 51 when only the oldest job is missing something", async () => {
    const { owner, ids } = await business("fifty-one", 51, [50]);
    const { json } = await inbox(owner);
    // The gap sits past the limit, so an empty list here is not "all clear".
    expect(json.data).toEqual([]);
    expect(json).toMatchObject({ checked: 50, totalActive: 51, skipped: 0 });

    // Control: the gap is real, and shows once that job is among the newest.
    await touched(ids[50], 0);
    const after = await inbox(owner);
    expect(after.json.data.map((r: { inspectionId: string }) => r.inspectionId)).toEqual([ids[50]]);
  }, 600_000);

  it("asks the database the same number of times for 1 job and for 50", async () => {
    const one = await business("one", 1, [0]);
    const fifty = await business("fifty", 50, Array.from({ length: 50 }, (_, i) => i));
    const forOne = await statements(() => inbox(one.owner));
    const forFifty = await statements(async () => {
      expect((await inbox(fifty.owner)).json.data).toHaveLength(50);
    });
    expect(forOne).toBeGreaterThan(0);
    expect(forFifty).toBe(forOne);
  }, 600_000);
});

describe.skipIf(!HAS_DB)("home page data by role on a real database", () => {
  let seed: HomeSeed;
  beforeAll(async () => {
    seed = await seedHomePage(prisma, { tag: RUN, now: new Date() });
  }, 240_000);

  it("the seed has one job needing attention, for the owner and the manager", async () => {
    for (const person of [seed.owner, seed.manager]) {
      const { json } = await inbox(person);
      expect(
        json.data.map((r: { propertyAddress: string }) => r.propertyAddress),
      ).toEqual([HOME_SEED_ATTENTION_ADDRESS]);
    }
    expect((await inbox(seed.staff)).status).toBe(403);
  }, 120_000);

  it("counts and lists only the caller's own business", async () => {
    const before = await inbox(seed.owner);
    const other = await seedHomePage(prisma, { tag: `${RUN}-other`, now: new Date() });
    const after = await inbox(seed.owner);
    expect(after.json).toEqual(before.json);
    expect(after.json).toMatchObject({ checked: 5, totalActive: 5 });
    // The other business does have a job to list, so the check can fail.
    const theirs = await inbox(other.owner);
    expect(theirs.json.data.map((r: { inspectionId: string }) => r.inspectionId)).toEqual([
      other.attentionJobId,
    ]);
  }, 240_000);

  it("a staff member is given no money, and the owner is", async () => {
    const counts = (p: Person) => as(p, homeCountsRoute, "/api/dashboard/home-counts");
    const invoices = (p: Person) => as(p, invoicesRoute, "/api/invoices?limit=20");

    const owner = await counts(seed.owner);
    expect(owner.json).toMatchObject({ mayViewMoney: true, awaitingPayment: 1 });
    expect((await invoices(seed.owner)).status).toBe(200);

    const staff = await counts(seed.staff);
    expect(staff.status).toBe(200);
    expect(staff.json).toMatchObject({ mayViewMoney: false, awaitingPayment: null });
    const refused = await invoices(seed.staff);
    expect(refused.status).toBe(403);
    expect(JSON.stringify(refused.json)).not.toMatch(/220000|INV-1/);
  }, 120_000);
});
