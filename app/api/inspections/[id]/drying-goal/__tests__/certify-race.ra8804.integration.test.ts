/**
 * RA-8804: a wet reading saved while the drying goal is being certified still
 * stops the certification.
 *
 * Real route, real database, two real transactions, with the order forced by
 * watching Postgres. Runs only with DATABASE_URL (CI Unit Tests job,
 * npm run test:db).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { Prisma } from "@prisma/client";

const getServerSession = vi.fn();
vi.mock("next-auth", () => ({
  getServerSession: (...a: unknown[]) => getServerSession(...a),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/pulse/notify-client-change", () => ({
  notifyClientDryingChange: async () => undefined,
}));

import { prisma } from "@/lib/prisma";
import { waitsBehind } from "@/lib/__tests__/helpers/waits-behind";
import { transition } from "@/lib/progress/service";
import { __resetRateLimitStore } from "@/lib/rate-limiter";
import { GET, POST, PUT } from "../route";
import { PATCH as groupReadings } from "../../group-readings/route";

const S = `ra8804-${Date.now().toString(36)}`;
const TX = { timeout: 20_000, maxWait: 10_000 };
let ownerId = "";
let orgId = "";
let colleagueId = "";

const reading = (inspectionId: string, over: Partial<Prisma.MoistureReadingUncheckedCreateInput>) => ({
  inspectionId,
  location: "Hall",
  surfaceType: "timber",
  moistureLevel: 10,
  depth: "Surface",
  isMonitoringPoint: true,
  ...over,
});

async function seedDryJob(tag: string) {
  const report = await prisma.report.create({
    data: {
      userId: ownerId,
      title: `${S} ${tag}`,
      clientName: "Client",
      propertyAddress: "1 Drying St, Brisbane QLD",
      hazardType: "WATER",
      insuranceType: "Building",
    },
  });
  const { id } = await prisma.inspection.create({
    data: {
      userId: ownerId,
      reportId: report.id,
      inspectionNumber: `${S}-${tag}`,
      propertyAddress: "1 Drying St, Brisbane QLD",
      propertyPostcode: "4000",
    },
  });
  await prisma.moistureReading.create({
    data: reading(id, { location: "Study", moistureLevel: 12, isBaseline: true, isMonitoringPoint: false }),
  });
  const hall = await prisma.moistureReading.create({ data: reading(id, {}) });
  await prisma.dryingGoalRecord.create({
    data: {
      inspectionId: id,
      targetCategory: "Category 1",
      targetClass: "Class 2",
      materialTargets: { timber: 12 },
    },
  });
  await prisma.claimProgress.create({
    data: { reportId: report.id, inspectionId: id, currentState: "DRYING_ACTIVE" },
  });
  return { id, hall: hall.id, report: report.id };
}

/** The version of the readings the panel is showing now. */
const shownNow = async (id: string): Promise<string> => {
  const res = await GET(new NextRequest(`http://localhost/api/inspections/${id}/drying-goal`), {
    params: Promise.resolve({ id }),
  });
  return (await res.json()).dryingGoal.evidenceVersion;
};
const certify = async (id: string, evidenceVersion: string) => {
  const res = await PUT(
    new NextRequest(`http://localhost/api/inspections/${id}/drying-goal`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ signedOffBy: true, evidenceVersion }),
    }),
    { params: Promise.resolve({ id }) },
  );
  return { status: res.status, json: await res.json() };
};
const goalOf = (inspectionId: string) =>
  prisma.dryingGoalRecord.findUniqueOrThrow({
    where: { inspectionId },
    select: { goalAchieved: true, signedOffBy: true },
  });

describe.skipIf(!process.env.DATABASE_URL)("RA-8804 sign-off and new readings take turns", () => {
  beforeAll(async () => {
    const owner = await prisma.user.create({
      data: { email: `${S}@test.local`, role: "ADMIN", subscriptionStatus: "ACTIVE" },
    });
    ownerId = owner.id;
    const org = await prisma.organization.create({ data: { name: S, ownerId, country: "AU" } });
    orgId = org.id;
    await prisma.user.update({ where: { id: ownerId }, data: { organizationId: orgId } });
    const colleague = await prisma.user.create({
      data: {
        email: `${S}-colleague@test.local`,
        role: "ADMIN",
        subscriptionStatus: "ACTIVE",
        organizationId: orgId,
      },
    });
    colleagueId = colleague.id;
    getServerSession.mockResolvedValue({ user: { id: ownerId, name: "Owner", role: "ADMIN" } });
  });

  afterAll(async () => {
    await prisma.inspection.deleteMany({ where: { userId: ownerId } });
    await prisma.report.deleteMany({ where: { userId: ownerId } });
    await prisma.organization.deleteMany({ where: { id: orgId } });
    await prisma.user.deleteMany({ where: { id: { in: [ownerId, colleagueId] } } });
  });

  it.each([
    [
      "a new wet reading",
      (tx: Prisma.TransactionClient, job: { id: string }) =>
        tx.moistureReading.create({ data: reading(job.id, { location: "Kitchen", moistureLevel: 30 }) }),
    ],
    [
      "a reading corrected to wet",
      (tx: Prisma.TransactionClient, job: { hall: string }) =>
        tx.moistureReading.update({ where: { id: job.hall }, data: { moistureLevel: 30 } }),
    ],
  ])("%s being saved at the same moment stops the sign-off", async (what, save) => {
    const job = await seedDryJob(what);
    const touched = async () =>
      (await prisma.inspection.findUniqueOrThrow({ where: { id: job.id } })).updatedAt;
    const before = await touched();
    const shown = await shownNow(job.id);
    let signing: ReturnType<typeof certify> | undefined;
    await prisma.$transaction(async (tx) => {
      await save(tx, job);
      signing = certify(job.id, shown);
      await waitsBehind(tx, signing);
    }, TX);
    const res = await signing!;
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ status: "IN_PROGRESS", failingReadings: [{ moistureLevel: 30 }] });
    expect(await goalOf(job.id)).toEqual({ goalAchieved: false, signedOffBy: null });
    // A refusal leaves the job as it was, so it never looks freshly worked on.
    expect(await touched()).toEqual(before);
  });

  it("the drying projection still counts a high first reading behind 200 newer ones (RA-9362)", async () => {
    const job = await seedDryJob("long history");
    await prisma.moistureReading.create({
      data: reading(job.id, { location: "Kitchen", moistureLevel: 40, recordedAt: new Date("2026-01-01T00:00:00Z") }),
    });
    await prisma.moistureReading.createMany({
      data: Array.from({ length: 201 }, () => reading(job.id, { moistureLevel: 8 })),
    });
    const res = await GET(new NextRequest(`http://localhost/api/inspections/${job.id}/drying-goal`), {
      params: Promise.resolve({ id: job.id }),
    });
    expect((await res.json()).projectedCompletion.day).toBeGreaterThan(0);
  });

  it("the drying projection leaves out withdrawn readings and humidity (RA-9362)", async () => {
    const job = await seedDryJob("withdrawn history");
    const old = { location: "Kitchen", recordedAt: new Date("2026-01-01T00:00:00Z") };
    await prisma.moistureReading.create({
      data: { ...reading(job.id, { ...old, moistureLevel: 40 }), invalidatedAt: new Date() },
    });
    await prisma.moistureReading.create({
      data: { ...reading(job.id, { ...old, moistureLevel: 70 }), unit: "RH" },
    });
    const res = await GET(new NextRequest(`http://localhost/api/inspections/${job.id}/drying-goal`), {
      params: Promise.resolve({ id: job.id }),
    });
    expect((await res.json()).projectedCompletion.day).toBe(0);
  });

  const step = (reportId: string, key: "certify_drying" | "initiate_closeout" = "certify_drying") =>
    transition({
      reportId,
      key,
      actorUserId: ownerId,
      actorRole: "ADMIN",
      actorName: "Owner",
    });
  const stateOf = async (reportId: string) =>
    (await prisma.claimProgress.findUniqueOrThrow({ where: { reportId } })).currentState;

  it.each([
    ["certify_drying", "DRYING_ACTIVE"],
    ["initiate_closeout", "DRYING_CERTIFIED"],
  ] as const)("a wet reading being saved during %s holds the claim", async (key, from) => {
    const job = await seedDryJob(key);
    await certify(job.id, await shownNow(job.id));
    if (key === "initiate_closeout") expect(await step(job.report)).toMatchObject({ ok: true });
    let moving: ReturnType<typeof step> | undefined;
    await prisma.$transaction(async (tx) => {
      await tx.moistureReading.create({ data: reading(job.id, { location: "Bath", moistureLevel: 30 }) });
      moving = step(job.report, key);
      await waitsBehind(tx, moving);
    }, TX);
    expect(await moving).toMatchObject({ ok: false, code: "GUARD_FAILED" });
    expect(await stateOf(job.report)).toBe(from);
  });

  it("a signed, still dry job moves past drying", async () => {
    const job = await seedDryJob("dry");
    await certify(job.id, await shownNow(job.id));
    expect(await step(job.report)).toMatchObject({ ok: true });
    expect(await stateOf(job.report)).toBe("DRYING_CERTIFIED");
  });

  it("grouping readings takes its turn behind a sign-off, so neither blocks the other", async () => {
    const job = await seedDryJob("group");
    let grouping: Promise<Response> | undefined;
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Inspection" WHERE "id" = ${job.id} FOR UPDATE`;
      grouping = groupReadings(
        new NextRequest(`http://localhost/api/inspections/${job.id}/group-readings`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ assignments: [{ name: "Ground floor", readingIds: [job.hall] }] }),
        }),
        { params: Promise.resolve({ id: job.id }) },
      );
      expect(await waitsBehind(tx, grouping)).toBe("waiting");
      // Nothing is written before its turn: the audit entry waits here too, so
      // waiting alone doesn't show that the readings did.
      expect(await prisma.moistureReading.findUniqueOrThrow({ where: { id: job.hall } })).toMatchObject({
        affectedArea: null,
      });
    }, TX);
    expect((await grouping!).status).toBe(200);
    expect(await prisma.moistureReading.findUniqueOrThrow({ where: { id: job.hall } })).toMatchObject({
      affectedArea: "Ground floor",
    });
  });

  it("the same person pressing twice records one sign-off", async () => {
    const job = await seedDryJob("twice");
    const shown = await shownNow(job.id);
    const both = await Promise.all([certify(job.id, shown), certify(job.id, shown)]);
    expect(both.filter((r) => r.json.signedOffBy === ownerId)).toHaveLength(1);
    expect(await goalOf(job.id)).toEqual({ goalAchieved: true, signedOffBy: ownerId });
  });

  it.each([
    ["signing", 0],
    ["signing again", 1],
  ])("two people %s at once record the one who got there first", async (what, earlier) => {
    const job = await seedDryJob(what);
    let shown = await shownNow(job.id);
    if (earlier) {
      await certify(job.id, shown);
      await prisma.moistureReading.create({ data: reading(job.id, { moistureLevel: 9 }) });
      // The version shown before the new reading no longer signs anything.
      expect((await certify(job.id, shown)).json).toMatchObject({ status: "IN_PROGRESS" });
      shown = await shownNow(job.id);
    }
    const as = (id: string) =>
      getServerSession.mockResolvedValueOnce({ user: { id, name: id, role: "ADMIN" } });
    let signing: Array<ReturnType<typeof certify>> = [];
    // Both have read the job before either can write.
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "Inspection" WHERE "id" = ${job.id} FOR UPDATE`;
      as(ownerId);
      as(colleagueId);
      signing = [certify(job.id, shown), certify(job.id, shown)];
      expect(await waitsBehind(tx, Promise.race(signing), 2)).toBe("waiting");
    }, TX);
    const answers = await Promise.all(signing);
    const won = answers.findIndex((r) => r.status === 200);
    expect(answers[1 - won].status).toBe(404);
    expect(await goalOf(job.id)).toEqual({
      goalAchieved: true,
      signedOffBy: [ownerId, colleagueId][won],
    });
    expect(await prisma.auditLog.count({ where: { inspectionId: job.id } })).toBe(earlier);
    // The one who lost changed nothing, so the job still carries the winner's time.
    expect((await jobOf(job.id)).updatedAt.toISOString()).toBe(answers[won].json.goalAchievedAt);
  });

  const jobOf = (id: string) =>
    prisma.inspection.findUniqueOrThrow({ where: { id }, select: { status: true, updatedAt: true } });
  const start = async (id: string) => {
    const res = await POST(
      new NextRequest(`http://localhost/api/inspections/${id}/drying-goal`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ targetCategory: "Category 1", targetClass: "Class 2" }),
      }),
      { params: Promise.resolve({ id }) },
    );
    return { status: res.status, json: await res.json() };
  };

  describe("a job that has ended (RA-7968)", () => {
    it.each(["COMPLETED", "CLOSED", "ARCHIVED", "REJECTED"] as const)(
      "%s: drying can't be started or signed off",
      async (status) => {
        const job = await seedDryJob(`ended ${status}`);
        const shown = await shownNow(job.id);
        await prisma.inspection.update({ where: { id: job.id }, data: { status } });
        const before = await jobOf(job.id);
        expect(await certify(job.id, shown)).toMatchObject({
          status: 423,
          json: { error: { code: "JOB_FINISHED" } },
        });
        expect(await goalOf(job.id)).toEqual({ goalAchieved: false, signedOffBy: null });
        await prisma.dryingGoalRecord.delete({ where: { inspectionId: job.id } });
        expect((await start(job.id)).status).toBe(423);
        expect(await prisma.dryingGoalRecord.count({ where: { inspectionId: job.id } })).toBe(0);
        expect(await jobOf(job.id)).toEqual(before);
      },
    );

    it.each([
      ["signed off", (id: string, shown: string) => certify(id, shown)],
      ["started", (id: string) => start(id)],
    ])("closed while drying was being %s, it is left alone", async (what, send) => {
      const job = await seedDryJob(`closing ${what}`);
      const shown = await shownNow(job.id);
      if (what === "started") await prisma.dryingGoalRecord.delete({ where: { inspectionId: job.id } });
      let sending: ReturnType<typeof certify> | undefined;
      await prisma.$transaction(async (tx) => {
        await tx.inspection.update({ where: { id: job.id }, data: { status: "CLOSED" } });
        sending = send(job.id, shown);
        expect(await waitsBehind(tx, sending)).toBe("waiting");
      }, TX);
      expect(await sending!).toMatchObject({ status: 423, json: { error: { code: "JOB_FINISHED" } } });
      expect(await prisma.dryingGoalRecord.count({ where: { inspectionId: job.id, goalAchieved: true } })).toBe(0);
      if (what === "started") {
        expect(await prisma.dryingGoalRecord.count({ where: { inspectionId: job.id } })).toBe(0);
      }
    });
  });

  describe("grouping readings (RA-8804)", () => {
    const group = async (id: string, assignments: unknown) =>
      (
        await groupReadings(
          new NextRequest(`http://localhost/api/inspections/${id}/group-readings`, {
            method: "PATCH",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ assignments, clearUnlisted: true }),
          }),
          { params: Promise.resolve({ id }) },
        )
      ).status;

    // The route takes ten a minute from one person.
    beforeEach(() => __resetRateLimitStore());

    it("a reading deleted or withdrawn since the preview refuses the lot", async () => {
      const job = await seedDryJob("stale groups");
      const labels = () =>
        prisma.moistureReading.findMany({
          where: { inspectionId: job.id },
          select: { id: true, affectedArea: true },
          orderBy: { id: "asc" },
        });
      const { id: withdrawn } = await prisma.moistureReading.findFirstOrThrow({
        where: { inspectionId: job.id, id: { not: job.hall } },
      });
      await prisma.moistureReading.update({ where: { id: withdrawn }, data: { invalidatedAt: new Date() } });
      await prisma.moistureReading.updateMany({ where: { inspectionId: job.id }, data: { affectedArea: "As it was" } });
      const before = await labels();
      for (const readingIds of [["gone"], [job.hall, "gone"], [job.hall, withdrawn]]) {
        expect(await group(job.id, [{ name: "Ground floor", readingIds }]), readingIds.join()).toBe(409);
      }
      expect(await labels()).toEqual(before);
      // The one still there can be grouped by itself.
      expect(await group(job.id, [{ name: "Ground floor", readingIds: [job.hall] }])).toBe(200);
    });

    it("one bad group refuses the lot and leaves every label", async () => {
      const job = await seedDryJob("bad groups");
      const hall = { name: "Ground floor", readingIds: [job.hall] };
      const labels = () =>
        prisma.moistureReading.findMany({
          where: { inspectionId: job.id },
          select: { id: true, affectedArea: true },
          orderBy: { id: "asc" },
        });
      await prisma.moistureReading.updateMany({
        where: { inspectionId: job.id },
        data: { affectedArea: "As it was" },
      });
      const before = await labels();
      for (const bad of [
        [null],
        [hall, null],
        [hall, { name: " ", readingIds: ["x"] }],
        [hall, { name: "Upstairs", readingIds: [] }],
        [hall, { name: "Upstairs", readingIds: ["x", 7] }],
        [hall, { name: "Upstairs", readingIds: [job.hall] }],
      ]) {
        expect(await group(job.id, bad), JSON.stringify(bad)).toBe(400);
      }
      expect(await labels()).toEqual(before);
      // The same reading listed twice in one group is only one reading.
      expect(await group(job.id, [{ ...hall, readingIds: [job.hall, job.hall] }])).toBe(200);
      expect((await labels()).find((r) => r.id === job.hall)!.affectedArea).toBe("Ground floor");
    });
  });
});
