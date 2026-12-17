/**
 * Return-visit round against a real database (npm run test:db).
 *
 * One job over three visits: a point is stopped as dry on visit 1, visit 2 is
 * submitted without it, and during visit 3 a lower reference reading puts it
 * above its goal. Visit 3 must ask for it again, and the rounds of visits 1
 * and 2 must still read as they were recorded.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "@/lib/prisma";
import { addPoint, loadVisitRound, saveReading, setPointOutcome } from "../visit-round-writes";
import { startVisit, submitVisit, type VisitWriteResult } from "../visit-writes";

const S = `round-${Date.now().toString(36)}`;

function ok<T>(result: VisitWriteResult<T>): T {
  if (!result.ok) throw new Error(`refused: ${result.refusal.message}`);
  return result.value;
}

describe.skipIf(!process.env.DATABASE_URL)("a stopped point whose goal moved, on Postgres", () => {
  let inspectionId = "";
  let userId = "";

  beforeAll(async () => {
    userId = (await prisma.user.create({ data: { email: `${S}@test.local` } })).id;
    inspectionId = (
      await prisma.inspection.create({
        data: { inspectionNumber: S, propertyAddress: "1 Round St", propertyPostcode: "4068", userId },
      })
    ).id;
  });
  afterAll(async () => {
    await prisma.moistureReading.deleteMany({ where: { inspectionId } });
    await prisma.inspection.deleteMany({ where: { id: inspectionId } });
    await prisma.user.deleteMany({ where: { id: userId } });
  });

  const start = async () =>
    ok(await startVisit({ id: inspectionId }, { inspectionId, userId, arrivedAt: new Date(), now: new Date() })).id;
  // The other submit items (arrival, photo, equipment) are not under test here.
  const submit = (id: string) => prisma.siteVisit.update({ where: { id }, data: { submittedAt: new Date() } });
  const round = async (visitId: string) =>
    (await loadVisitRound(inspectionId, visitId))!.points.map((p) => [p.room, p.status, p.today?.moistureLevel ?? null, p.outcome]);

  it("asks for it on the next visit and leaves the submitted rounds as recorded", async () => {
    const scope = { id: inspectionId };
    const point = (room: string, moistureLevel: number) => ({ room, position: null, material: "plasterboard", sketchRoomId: null, moistureLevel });
    const on = (visitId: string, pointId: string) => ({ inspectionId, visitId, pointId, userId, now: new Date() });

    const v1 = await start();
    // Typed " hall" on site: stored under the job's own area name.
    await prisma.affectedArea.create({
      data: { inspectionId, roomZoneId: "Hall", affectedSquareFootage: 10, waterSource: "clean water" },
    });
    const added = ok(await addPoint(scope, { inspectionId, visitId: v1, userId, now: new Date(), data: point(" hall", 1) })).point;
    expect(added.room).toBe("Hall");
    const hall = added.id;
    const kitchen = ok(await addPoint(scope, { inspectionId, visitId: v1, userId, now: new Date(), data: point("Kitchen", 24) })).point.id;
    ok(await setPointOutcome(scope, { ...on(v1, hall), outcome: "DRY_STOPPED" }));
    await submit(v1);

    const v2 = await start();
    expect(await round(v2)).toEqual([["Kitchen", "ACTIVE", null, null]]);
    ok(await saveReading(scope, { ...on(v2, kitchen), moistureLevel: 20 }));
    await submit(v2);

    const v3 = await start();
    expect(await round(v3)).toEqual([["Kitchen", "ACTIVE", null, null]]);
    // A drier reference reading lowers the goal below the Hall's last reading.
    await prisma.moistureReading.create({
      data: { inspectionId, location: "Spare room", surfaceType: "plasterboard", moistureLevel: 0.4, depth: "Surface", isBaseline: true },
    });

    expect(await round(v3)).toEqual([["Hall", "ACTIVE", null, null], ["Kitchen", "ACTIVE", null, null]]);
    // Submit asks for it too, though the visit began before the goal moved.
    const refused = await submitVisit(scope, { inspectionId, visitId: v3, userId, now: new Date() });
    expect(!refused.ok && refused.refusal.missing?.map((x) => x.label)).toEqual(
      expect.arrayContaining(["Hall: reading or reason", "Kitchen: reading or reason"]),
    );
    ok(await saveReading(scope, { ...on(v3, hall), moistureLevel: 0.9 }));
    expect(await round(v3)).toEqual([["Hall", "ACTIVE", 0.9, null], ["Kitchen", "ACTIVE", null, null]]);

    // Marked dry today, then the goal moves again: the round and Submit agree
    // that the Hall is not done.
    ok(await saveReading(scope, { ...on(v3, hall), moistureLevel: 0.3 }));
    ok(await setPointOutcome(scope, { ...on(v3, hall), outcome: "DRY_STOPPED" }));
    ok(await setPointOutcome(scope, { ...on(v3, kitchen), outcome: "NO_ACCESS" }));
    expect(await loadVisitRound(inspectionId, v3)).toMatchObject({ done: 2, total: 2 });
    await prisma.moistureReading.updateMany({ where: { inspectionId, isBaseline: true }, data: { moistureLevel: 0.2 } });
    expect(await loadVisitRound(inspectionId, v3)).toMatchObject({ done: 1, total: 2 });
    const stale = await submitVisit(scope, { inspectionId, visitId: v3, userId, now: new Date() });
    expect(!stale.ok && stale.refusal.missing?.map((x) => x.label)).toContain("Hall: marked dry but now above its drying goal");

    expect(await round(v1)).toEqual([["Hall", "STOPPED", 1, "DRY_STOPPED"], ["Kitchen", "ACTIVE", 24, null]]);
    expect(await round(v2)).toEqual([["Kitchen", "ACTIVE", 20, null]]);
  });
});
