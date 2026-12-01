/**
 * RA-8756, on a real database: an inspection draft save deletes only the child
 * rows the form loaded and no longer holds, for every list.
 *
 * Before the fix one draft save deleted every scope line on the job and wrote
 * back the form's checkbox lines with three fields, and deleted every affected
 * area the payload did not name. A scope line from the Scope screen, the
 * equipment calculator or AI scope generation lost its quantity, unit, rate,
 * clause reference, justification, Xero code and room links; an area added on
 * another screen after the form opened was lost.
 *
 * Scope lines written elsewhere are planted with a distinct value in EVERY
 * column (read from the Prisma model, so a column added later is covered) and
 * compared column for column after the save.
 *
 * Runs only with DATABASE_URL (npm run test:db).
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const getServerSession = vi.fn();
vi.mock("next-auth", () => ({
  getServerSession: (...a: unknown[]) => getServerSession(...a),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));

import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { PUT } from "../route";
import { expectRefused } from "@/tests/helpers/expect-refused";

const HAS_DB = !!process.env.DATABASE_URL;
const S = `ra8756-${Date.now().toString(36)}`;

/** Columns a draft save may legitimately change on a row it keeps. */
const MAY_CHANGE = new Set(["updatedAt"]);
const SCOPE_COLUMNS = Object.values(Prisma.ScopeItemScalarFieldEnum).filter((f) => !MAY_CHANGE.has(f));
const AREA_COLUMNS = Object.values(Prisma.AffectedAreaScalarFieldEnum).filter((f) => !MAY_CHANGE.has(f));

const snapshot = (row: Record<string, unknown> | null | undefined, columns: string[]) =>
  row == null
    ? "deleted"
    : JSON.stringify(columns.map((c) => (row[c] instanceof Date ? (row[c] as Date).toISOString() : row[c])));

let run = 0;

async function job() {
  const n = run++;
  const owner = await prisma.user.create({ data: { email: `${S}-owner-${n}@test.local`, role: "ADMIN" } });
  getServerSession.mockResolvedValue({ user: { id: owner.id } });
  const insp = await prisma.inspection.create({
    data: {
      inspectionNumber: `${S}-${n}`,
      propertyAddress: "1 Scope St",
      propertyPostcode: "4068",
      userId: owner.id,
      status: "DRAFT",
    },
  });
  const room = await prisma.room.create({ data: { inspectionId: insp.id, name: "Kitchen" } });
  const sketch = await prisma.claimSketch.create({ data: { inspectionId: insp.id } });
  const sketchRoom = await prisma.sketchRoom.create({
    data: { sketchId: sketch.id, fabricObjectId: `${S}-room-${n}`, name: "Kitchen" },
  });
  return { owner, insp, room, sketchRoom };
}

/** A scope line as another screen writes it: every column holds a distinct, non-default value. */
async function plantScope(
  inspectionId: string,
  roomId: string,
  sketchRoomId: string,
  k: number,
  over: Partial<Prisma.ScopeItemUncheckedCreateInput>,
) {
  const values: Prisma.ScopeItemUncheckedCreateInput = {
    inspectionId,
    itemType: `planted_${k}`,
    description: `Planted line ${k}`,
    areaId: `area-ref-${k}`,
    quantity: 3 + k,
    unit: "m²",
    specification: `spec ${k}`,
    autoDetermined: true,
    justification: `IICRC S500:2021 §12.${k}`,
    source: null,
    clauseRef: `S500:2021 §12.${k}`,
    isRequired: false,
    isSelected: false,
    xeroAccountCode: `4${k}0`,
    rateSource: "price_list",
    suggestedRate: 55.5 + k,
    roomId,
    sketchRoomId,
    createdAt: new Date(Date.UTC(2026, 10, 1, 1, 0, k)),
    ...over,
  };
  const planted = SCOPE_COLUMNS.filter((c) => !(c in values) && c !== "id");
  // A new ScopeItem column must get a planted value here, or nothing would
  // show a save wiping it.
  expect(planted, "scope columns with no planted value").toEqual([]);
  return prisma.scopeItem.create({ data: values });
}

function put(inspectionId: string, body: Record<string, unknown>) {
  return PUT(
    new NextRequest(`http://localhost/api/inspections/${inspectionId}/draft-snapshot`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        environmentalData: null,
        moistureReadings: [],
        affectedAreas: [],
        scopeItems: [],
        ...body,
      }),
    }),
    { params: Promise.resolve({ id: inspectionId }) },
  );
}

const areaPayload = (row: { id: string; roomZoneId: string }) => ({
  id: row.id,
  roomZoneId: row.roomZoneId,
  affectedAreaSqm: 10,
  waterSource: "Clean Water",
  timeSinceLoss: 4,
});

describe.skipIf(!HAS_DB)("RA-8756 draft save keeps child rows it did not load", () => {
  beforeEach(() => getServerSession.mockReset());

  afterAll(async () => {
    const where = { inspection: { inspectionNumber: { startsWith: S } } };
    await prisma.scopeItem.deleteMany({ where });
    await prisma.affectedArea.deleteMany({ where });
    await prisma.moistureReading.deleteMany({ where });
    await prisma.evidenceItem.deleteMany({ where });
    await prisma.sketchRoom.deleteMany({ where: { sketch: where } });
    await prisma.claimSketch.deleteMany({ where });
    await prisma.room.deleteMany({ where });
    await prisma.inspection.deleteMany({ where: { inspectionNumber: { startsWith: S } } });
    await prisma.user.deleteMany({ where: { email: { startsWith: S } } });
  });

  it("keeps every scope line written elsewhere, column for column, and removes only the loaded line the technician unticked", async () => {
    const { insp, room, sketchRoom } = await job();
    // What the form loaded: two of its own checkbox lines.
    const kept = await plantScope(insp.id, room.id, sketchRoom.id, 1, { itemType: "demolish_drywall", source: null });
    const unticked = await plantScope(insp.id, room.id, sketchRoom.id, 2, { itemType: "remove_carpet", source: null });
    // Written by other screens, before and after the form opened.
    const others = [
      await plantScope(insp.id, room.id, sketchRoom.id, 3, { itemType: "air_mover", source: "equipment_calculator" }),
      await plantScope(insp.id, room.id, sketchRoom.id, 4, { itemType: "mould_remediation", source: "ai_generate_scope" }),
      await plantScope(insp.id, room.id, sketchRoom.id, 5, { itemType: "Extraction", source: null }),
      // Same type as a form checkbox, added on the Scope screen after the form loaded.
      await plantScope(insp.id, room.id, sketchRoom.id, 6, { itemType: "demolish_drywall", source: null }),
    ];
    const before = new Map(others.map((row) => [row.id, snapshot(row, SCOPE_COLUMNS)]));
    const keptBefore = snapshot(kept, SCOPE_COLUMNS.filter((c) => c !== "specification"));

    const res = await put(insp.id, {
      baseIds: { moistureReadings: [], scopeItems: [kept.id, unticked.id] },
      scopeItems: [{ id: kept.id, itemType: "demolish_drywall", description: "Demolish Drywall", specification: "1.5 m" }],
    });
    expect(res.status).toBe(200);

    const after = await prisma.scopeItem.findMany({ where: { inspectionId: insp.id } });
    const byId = new Map(after.map((row) => [row.id, row as Record<string, unknown>]));
    for (const [rowId, pinned] of before) {
      expect(snapshot(byId.get(rowId), SCOPE_COLUMNS), `line ${rowId}`).toBe(pinned);
    }
    expect(byId.has(unticked.id), "the unticked loaded line is removed").toBe(false);
    // The kept line is the same row: only its specification changed.
    expect(byId.get(kept.id)?.specification).toBe("1.5 m");
    expect(snapshot(byId.get(kept.id), SCOPE_COLUMNS.filter((c) => c !== "specification"))).toBe(keptBefore);
    expect(after).toHaveLength(5);
  });

  it("keeps an area added after the form loaded, removes the loaded area the technician removed, and keeps the kept area's room link", async () => {
    const { insp, room } = await job();
    const keptArea = await prisma.affectedArea.create({
      data: { inspectionId: insp.id, roomZoneId: "Kitchen", affectedSquareFootage: 107.6, affectedAreaSqm: 10,
        waterSource: "Clean Water", roomId: room.id, photos: "[\"a.jpg\"]", category: "2", class: "2" },
    });
    const removedArea = await prisma.affectedArea.create({
      data: { inspectionId: insp.id, roomZoneId: "Hallway", affectedSquareFootage: 50, waterSource: "Clean Water" },
    });
    // Added on another screen after the form opened.
    const lateArea = await prisma.affectedArea.create({
      data: { inspectionId: insp.id, roomZoneId: "Laundry", affectedSquareFootage: 40, affectedAreaSqm: 3.7,
        waterSource: "Grey Water", roomId: room.id, description: "Added on the job page", category: "2", class: "3" },
    });
    const lateBefore = snapshot(lateArea, AREA_COLUMNS);

    const res = await put(insp.id, {
      baseIds: { moistureReadings: [], affectedAreas: [keptArea.id, removedArea.id] },
      affectedAreas: [areaPayload(keptArea)],
    });
    expect(res.status).toBe(200);

    const after = await prisma.affectedArea.findMany({ where: { inspectionId: insp.id } });
    const byId = new Map(after.map((row) => [row.id, row as Record<string, unknown>]));
    expect(snapshot(byId.get(lateArea.id), AREA_COLUMNS)).toBe(lateBefore);
    expect(byId.has(removedArea.id)).toBe(false);
    expect(byId.get(keptArea.id)).toMatchObject({ roomId: room.id, photos: "[\"a.jpg\"]", category: "2" });
  });

  it("deletes nothing from a list whose baseIds the client did not send", async () => {
    const { insp, room, sketchRoom } = await job();
    const line = await plantScope(insp.id, room.id, sketchRoom.id, 7, { itemType: "remove_carpet" });
    const area = await prisma.affectedArea.create({
      data: { inspectionId: insp.id, roomZoneId: "Study", affectedSquareFootage: 20, waterSource: "Clean Water" },
    });

    const res = await put(insp.id, { baseIds: { moistureReadings: [] } });
    expect(res.status).toBe(200);

    expect(snapshot(await prisma.scopeItem.findUnique({ where: { id: line.id } }), SCOPE_COLUMNS))
      .toBe(snapshot(line, SCOPE_COLUMNS));
    expect(await prisma.affectedArea.count({ where: { id: area.id } })).toBe(1);
  });

  it("never deletes a signed moisture reading: the save is refused by name and nothing changes", async () => {
    const { owner, insp, room, sketchRoom } = await job();
    const evidence = await prisma.evidenceItem.create({
      data: { inspectionId: insp.id, evidenceClass: "MOISTURE_READING", title: "Signed wall reading",
        capturedById: owner.id, capturedByName: "Owner" },
    });
    const signed = await prisma.moistureReading.create({
      data: { inspectionId: insp.id, location: "North wall", surfaceType: "Plasterboard", moistureLevel: 21,
        depth: "Surface", evidenceItemId: evidence.id },
    });
    const line = await plantScope(insp.id, room.id, sketchRoom.id, 8, { itemType: "remove_carpet" });

    const res = await put(insp.id, {
      baseIds: { moistureReadings: [signed.id], scopeItems: [line.id] },
    });
    await expectRefused(res, 409, /SIGNED_ROW_REFUSED/);
    expect(await prisma.moistureReading.count({ where: { id: signed.id } })).toBe(1);
    expect(await prisma.scopeItem.count({ where: { id: line.id } })).toBe(1);
  });

  it("does not duplicate a newly ticked line or a new area across repeated saves", async () => {
    const { insp } = await job();
    const lineId = crypto.randomUUID();
    const areaId = crypto.randomUUID();
    const body = {
      baseIds: { moistureReadings: [], scopeItems: [lineId], affectedAreas: [areaId] },
      scopeItems: [{ id: lineId, itemType: "remove_carpet", description: "Remove Carpet", specification: null }],
      affectedAreas: [areaPayload({ id: areaId, roomZoneId: "Lounge" })],
    };
    expect((await put(insp.id, body)).status).toBe(200);
    expect((await put(insp.id, body)).status).toBe(200);
    expect(await prisma.scopeItem.count({ where: { inspectionId: insp.id } })).toBe(1);
    expect(await prisma.affectedArea.count({ where: { inspectionId: insp.id } })).toBe(1);
  });

  it("refuses a save that holds a stored line or area it never claimed as loaded, and changes nothing", async () => {
    const { insp, room, sketchRoom } = await job();
    const line = await plantScope(insp.id, room.id, sketchRoom.id, 10, { itemType: "demolish_drywall" });
    const area = await prisma.affectedArea.create({
      data: { inspectionId: insp.id, roomZoneId: "Ensuite", affectedSquareFootage: 30, affectedAreaSqm: 2.8,
        waterSource: "Clean Water", roomId: room.id, description: "Added on the job page" },
    });

    const scopeRes = await put(insp.id, {
      baseIds: { moistureReadings: [], scopeItems: [] },
      scopeItems: [{ id: line.id, itemType: "demolish_drywall", description: "Demolish Drywall", specification: "overwritten" }],
    });
    await expectRefused(scopeRes, 409, /This form is out of date/);
    const areaRes = await put(insp.id, {
      baseIds: { moistureReadings: [], affectedAreas: [] },
      affectedAreas: [areaPayload({ id: area.id, roomZoneId: "Overwritten" })],
    });
    await expectRefused(areaRes, 409, /This form is out of date/);

    expect(snapshot(await prisma.scopeItem.findUnique({ where: { id: line.id } }), SCOPE_COLUMNS))
      .toBe(snapshot(line, SCOPE_COLUMNS));
    expect(snapshot(await prisma.affectedArea.findUnique({ where: { id: area.id } }), AREA_COLUMNS))
      .toBe(snapshot(area, AREA_COLUMNS));
  });

  it("refuses an out-of-date form that sends scope lines without ids, and changes nothing", async () => {
    const { insp, room, sketchRoom } = await job();
    const line = await plantScope(insp.id, room.id, sketchRoom.id, 9, { itemType: "remove_carpet" });
    const res = await put(insp.id, {
      baseIds: { moistureReadings: [] },
      scopeItems: [{ itemType: "remove_carpet", description: "Remove Carpet", specification: null }],
    });
    await expectRefused(res, 409, /This form is out of date/);
    const after = await prisma.scopeItem.findMany({ where: { inspectionId: insp.id } });
    expect(after.map((row) => row.id)).toEqual([line.id]);
  });
});
