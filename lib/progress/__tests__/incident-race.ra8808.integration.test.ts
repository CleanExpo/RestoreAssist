/**
 * RA-8808: an incident saved while a claim step is being taken still holds
 * the claim.
 *
 * Real service, real routes, real database and two real transactions. The
 * order is forced by watching Postgres until the second one is waiting, so no
 * test depends on timing. Runs only with DATABASE_URL (CI Unit Tests job,
 * npm run test:db).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { ClaimState } from "@prisma/client";

const getServerSession = vi.fn();
vi.mock("next-auth", () => ({
  getServerSession: (...a: unknown[]) => getServerSession(...a),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));

import { prisma } from "@/lib/prisma";
import { POST as logIncident } from "@/app/api/whs/route";
import { PATCH as changeIncident } from "@/app/api/whs/[id]/route";
import { flagWhsHazard } from "@/lib/live-teacher/tools/flag-whs-hazard";
import { lockInspectionIncidents } from "@/lib/whs/incident-lock";
import { judgeDrying, loadDryingEvidence, signOffRecord } from "@/lib/drying-goal/evidence";
import { transition } from "../service";
import type { TransitionKey } from "../state-machine";

const S = `ra8808-${Date.now().toString(36)}`;
const TX = { timeout: 20_000, maxWait: 10_000 };
let ownerId = "";
let orgId = "";

async function seedClaim(tag: string, currentState: ClaimState) {
  const report = await prisma.report.create({
    data: {
      userId: ownerId,
      title: `${S} ${tag}`,
      clientName: "Client",
      propertyAddress: "1 Safety St, Brisbane QLD",
      hazardType: "WATER",
      insuranceType: "Building",
    },
  });
  const inspection = await prisma.inspection.create({
    data: {
      userId: ownerId,
      reportId: report.id,
      inspectionNumber: `${S}-${tag}`,
      propertyAddress: "1 Safety St, Brisbane QLD",
      propertyPostcode: "4000",
      claimType: "WATER",
    },
  });
  await prisma.claimProgress.create({
    data: { reportId: report.id, inspectionId: inspection.id, currentState },
  });
  return { report: report.id, inspection: inspection.id };
}

/** Closeout checks drying too, so without this the drying check would refuse first. */
async function signDrying(inspectionId: string) {
  const row = { inspectionId, location: "Hall", surfaceType: "timber", moistureLevel: 10, depth: "Surface" };
  await prisma.moistureReading.createMany({
    data: [{ ...row, location: "Study", isBaseline: true }, { ...row, isMonitoringPoint: true }],
  });
  const now = new Date();
  await prisma.dryingGoalRecord.create({
    data: {
      inspectionId,
      targetCategory: "Category 1",
      targetClass: "Class 2",
      materialTargets: {},
      goalAchieved: true,
      goalAchievedAt: now,
      signedOffBy: ownerId,
      signedOffAt: now,
      finalReadingsSnapshot: signOffRecord(judgeDrying(await loadDryingEvidence(prisma, inspectionId), {})),
    },
  });
}

const incident = (inspectionId: string | null, status = "OPEN") =>
  prisma.wHSIncident.create({
    data: {
      userId: ownerId,
      inspectionId,
      incidentType: "electrical",
      severity: "HIGH",
      status,
      incidentDate: new Date(),
    },
  });

const step = (reportId: string, key: TransitionKey) =>
  transition({
    reportId,
    key,
    actorUserId: ownerId,
    actorRole: "ADMIN",
    actorName: "Owner",
  });

const claimOf = (reportId: string) =>
  prisma.claimProgress.findUniqueOrThrow({
    where: { reportId },
    select: { currentState: true, version: true, transitions: { select: { id: true } } },
  });

/** Resolves "waiting" once a transaction queues on an incident lock, or "finished". */
async function waitsOrFinishes(work: Promise<unknown>) {
  let finished = false;
  const done = () => {
    finished = true;
  };
  work.then(done, done);
  for (let i = 0; i < 200; i += 1) {
    if (finished) return "finished";
    const [{ n }] = await prisma.$queryRaw<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`;
    if (n > 0) return "waiting";
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("neither waited nor finished");
}

const patch = (id: string, body: object) =>
  changeIncident(
    new NextRequest(`http://localhost/api/whs/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) },
  );

describe.skipIf(!process.env.DATABASE_URL)("RA-8808 incidents and claim steps take turns", () => {
  beforeAll(async () => {
    const owner = await prisma.user.create({
      data: { email: `${S}@test.local`, role: "ADMIN", subscriptionStatus: "ACTIVE" },
    });
    ownerId = owner.id;
    const org = await prisma.organization.create({
      data: { name: S, ownerId, country: "AU" },
    });
    orgId = org.id;
    await prisma.user.update({ where: { id: ownerId }, data: { organizationId: orgId } });
    getServerSession.mockResolvedValue({ user: { id: ownerId, name: "Owner", role: "ADMIN" } });
  });

  afterAll(async () => {
    const mine = { where: { userId: ownerId } };
    await prisma.wHSIncident.deleteMany(mine);
    await prisma.inspection.deleteMany(mine);
    await prisma.report.deleteMany(mine);
    await prisma.organization.deleteMany({ where: { id: orgId } });
    await prisma.user.deleteMany({ where: { id: ownerId } });
  });

  it.each([
    ["whs_cleared", "WHS_HOLD"],
    ["initiate_closeout", "DRYING_CERTIFIED"],
  ] as Array<[TransitionKey, ClaimState]>)(
    "%s is refused when an incident is being saved at the same moment",
    async (key, from) => {
      const claim = await seedClaim(key, from);
      await signDrying(claim.inspection);
      let taken: ReturnType<typeof step> | undefined;
      await prisma.$transaction(async (tx) => {
        await flagWhsHazard(
          { inspectionId: claim.inspection, hazardType: "electrical", severity: "HIGH" },
          { userId: ownerId, tx },
        );
        taken = step(claim.report, key);
        expect(await waitsOrFinishes(taken)).toBe("waiting");
      }, TX);

      const refused = await taken;
      expect(refused).toMatchObject({ ok: false, code: "GUARD_FAILED" });
      // The incident is the reason, and nothing else on the job is.
      expect(JSON.stringify(refused)).toMatch(/incident/i);
      expect(await claimOf(claim.report)).toEqual({
        currentState: from,
        version: 0,
        transitions: [],
      });

      await prisma.wHSIncident.updateMany({ where: { inspectionId: claim.inspection }, data: { status: "CLOSED" } });
      expect(await step(claim.report, key)).toMatchObject({ ok: true });
    },
  );

  it("a hold is not raised for an incident that is being closed at the same moment", async () => {
    const claim = await seedClaim("raise", "STABILISATION_ACTIVE");
    const { id } = await incident(claim.inspection);
    let taken: ReturnType<typeof step> | undefined;
    await prisma.$transaction(async (tx) => {
      await lockInspectionIncidents(tx, claim.inspection);
      await tx.wHSIncident.update({ where: { id }, data: { status: "CLOSED" } });
      taken = step(claim.report, "whs_incident_raised");
      await waitsOrFinishes(taken);
    }, TX);
    expect(await taken).toMatchObject({ ok: false, code: "GUARD_FAILED" });
    expect((await claimOf(claim.report)).currentState).toBe("STABILISATION_ACTIVE");
  });

  it("every way of saving an incident waits for the claim step to finish", async () => {
    const claim = await seedClaim("writers", "WHS_HOLD");
    const elsewhere = await seedClaim("elsewhere", "WHS_HOLD");
    const reopened = await incident(claim.inspection, "CLOSED");
    const movedIn = await incident(null);
    const movedOut = await incident(claim.inspection, "CLOSED");
    const writers: Array<[string, () => Promise<unknown>]> = [
      [
        "logged by a person",
        () =>
          logIncident(
            new NextRequest("http://localhost/api/whs", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({
                incidentType: "electrical",
                severity: "HIGH",
                incidentDate: new Date().toISOString(),
                inspectionId: claim.inspection,
              }),
            }),
          ).then((res) => expect(res.status).toBe(201)),
      ],
      ["reopened", () => patch(reopened.id, { status: "OPEN" }).then((r) => expect(r.status).toBe(200))],
      [
        "moved onto the job",
        () => patch(movedIn.id, { inspectionId: claim.inspection }).then((r) => expect(r.status).toBe(200)),
      ],
      [
        "moved off the job",
        () => patch(movedOut.id, { inspectionId: elsewhere.inspection }).then((r) => expect(r.status).toBe(200)),
      ],
      [
        "flagged by the live teacher",
        () =>
          flagWhsHazard(
            { inspectionId: claim.inspection, hazardType: "electrical", severity: "HIGH" },
            { userId: ownerId },
          ),
      ],
    ];
    for (const [how, write] of writers) {
      let saved: Promise<unknown> | undefined;
      await prisma.$transaction(async (tx) => {
        await lockInspectionIncidents(tx, claim.inspection);
        saved = write();
        expect(`${how}: ${await waitsOrFinishes(saved)}`).toBe(`${how}: waiting`);
      }, TX);
      await saved;
    }
  });

  it("the step goes ahead, with its record, when nothing is unresolved", async () => {
    const claim = await seedClaim("clear", "WHS_HOLD");
    await incident(claim.inspection, "CLOSED");
    expect(await step(claim.report, "whs_cleared")).toMatchObject({ ok: true });
    const after = await claimOf(claim.report);
    expect(after.currentState).toBe("STABILISATION_ACTIVE");
    expect(after.transitions).toHaveLength(1);
  });
});
