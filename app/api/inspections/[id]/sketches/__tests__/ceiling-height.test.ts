/**
 * POST /sketches keeps SketchRoom.heightM in sync with the canvas, clearing
 * it when absent or implausible. Only new or changed out-of-range heights
 * block a save.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import { prisma as scopePrisma } from "@/lib/prisma";
import { NextRequest } from "next/server";

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
// D-028: create/update handlers gate on assertInspectionAssignedWrite.
vi.mock("@/lib/auth/assert-tenancy", () => ({
  // D-028: scoped writes run their work against the mocked client here;
  // the claim itself is proven against Postgres in the integration table.
  writeWithinInspectionScope: async (
    _scope: unknown,
    _data: unknown,
    work: (tx: unknown) => unknown,
  ) => work(scopePrisma),
  assertInspectionAssignedWrite: vi.fn(async () => ({
    ok: true,
    data: {
      inspectionWhere: { id: "insp-1" },
      inspectionManyWhere: { id: "insp-1" },
      childInspectionFilter: undefined,
      viaAssignment: false,
    },
  })),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    claimSketch: {
      findFirst: vi.fn(),
      findMany: vi.fn(async () => []),
      update: vi.fn(),
      create: vi.fn(),
    },
    sketchUnderlayReference: {
      findFirst: vi.fn(async () => null),
      update: vi.fn(),
    },
    material: { findMany: vi.fn(async () => []) },
    sketchElement: {
      deleteMany: vi.fn(async () => ({ count: 0 })),
      createMany: vi.fn(async () => ({ count: 0 })),
    },
    sketchRoom: {
      findMany: vi.fn(async () => []),
      create: vi.fn(async () => ({ id: "sr_1" })),
      update: vi.fn(async () => ({ id: "sr_existing" })),
    },
    sketchMoistureReading: {
      deleteMany: vi.fn(async () => ({ count: 0 })),
      createMany: vi.fn(),
    },
    $transaction: vi.fn(async (ops: unknown[]) => Promise.all(ops)),
  },
}));

import { getServerSession } from "next-auth";
import { prisma } from "@/lib/prisma";
import { POST } from "../route";
import { computeTargetCurve } from "@/lib/drying/target-curve";
import { calculateHepaNegativeAir } from "@/lib/equipment-hepa-negative-air";
import { metricsFromSketchRoom, volumeM3 } from "@/lib/sketch/room-derived-metrics";
import { extractSketchEstimate } from "@/lib/sketch-estimate-extractor";

const mockSession = getServerSession as unknown as ReturnType<typeof vi.fn>;
const p = prisma as unknown as {
  claimSketch: {
    findFirst: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
  };
  sketchRoom: {
    findMany: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
  };
};

beforeEach(() => {
  vi.clearAllMocks();
  mockSession.mockResolvedValue({ user: { id: "u_1" } });
});


function room(data: Record<string, unknown> = {}) {
  return {
    type: "polygon",
    points: [
      { x: 0, y: 0 },
      { x: 400, y: 0 },
      { x: 400, y: 300 },
      { x: 0, y: 300 },
    ],
    data: { type: "room", id: "room-1", label: "Lounge", ...data },
  };
}

function post(objects: unknown[]) {
  return POST(
    new NextRequest("http://localhost/api/inspections/i1/sketches", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        floorNumber: 0,
        sketchData: { scaleConfig: { pxPerMetre: 100 }, objects },
      }),
    }),
    { params: Promise.resolve({ id: "i1" }) },
  );
}

function existingRoomRow() {
  return {
    id: "sr_existing",
    fabricObjectId: "room-1",
    name: "Lounge",
    geometryJson: {},
    originalAreaM2: 12,
    originalGeometryJson: null,
    confirmedAt: null,
    confirmedBy: null,
    _count: { evidencePins: 0, moistureReadings: 0, hazards: 0 },
  };
}

function mockStoredCanvas(objects: unknown[]) {
  p.claimSketch.findFirst.mockResolvedValueOnce({
    id: "s_1",
    sketchData: { objects },
    updatedAt: new Date("2026-09-20T00:00:00.000Z"),
  });
}

function mockExistingSketch(objects: unknown[] = []) {
  mockStoredCanvas(objects);
  p.claimSketch.update.mockResolvedValueOnce({ id: "s_1" });
  p.sketchRoom.findMany
    .mockResolvedValueOnce([existingRoomRow()])
    .mockResolvedValueOnce([]);
}

describe("sketch POST - ceiling height persistence", () => {
  it("writes heightM on create and the volume follows from area x height", async () => {
    p.claimSketch.findFirst.mockResolvedValueOnce(null);
    p.claimSketch.create.mockResolvedValueOnce({ id: "s_new" });

    const res = await post([room({ ceilingHeightM: 2.7 })]);

    expect(res.status).toBe(201);
    const data = p.sketchRoom.create.mock.calls[0][0].data;
    expect(data.heightM).toBe(2.7);
    expect(data.areaM2).toBe(12);
    expect(
      volumeM3(
        metricsFromSketchRoom({ areaM2: data.areaM2, heightM: data.heightM }),
      ),
    ).toBe(32.4);
  });

  it("falls back to data.heightM (RoomPlan import) on create", async () => {
    p.claimSketch.findFirst.mockResolvedValueOnce(null);
    p.claimSketch.create.mockResolvedValueOnce({ id: "s_new" });
    await post([room({ heightM: 2.4 })]);
    expect(p.sketchRoom.create.mock.calls[0][0].data.heightM).toBe(2.4);
  });

  it("writes heightM on update", async () => {
    mockExistingSketch();
    const res = await post([room({ ceilingHeightM: 3 })]);
    expect(res.status).toBe(201);
    expect(p.sketchRoom.update.mock.calls[0][0].data.heightM).toBe(3);
  });

  it("allows a room rename with an unchanged legacy ceiling", async () => {
    mockExistingSketch([room({ ceilingHeightM: 9 })]);
    const res = await post([room({ label: "Study", ceilingHeightM: 9 })]);

    expect(res.status).toBe(201);
    expect(p.sketchRoom.update.mock.calls[0][0].data.heightM).toBeNull();
  });

  it("refuses a legacy ceiling changed to another out-of-range height", async () => {
    mockStoredCanvas([room({ heightM: 9 })]);
    const res = await post([room({ ceilingHeightM: 10 })]);

    expect(res.status).toBe(400);
    expect(p.claimSketch.update).not.toHaveBeenCalled();
  });

  it("refuses a new room even when its height matches a legacy ceiling", async () => {
    mockStoredCanvas([room({ heightM: 9 })]);
    const res = await post([
      room({ id: "room-2", label: "Study", ceilingHeightM: 9 }),
      room({ heightM: 9 }),
    ]);

    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toContain(
      "Ceiling height must be between 1.8 m and 8 m. Check: Study.",
    );
    expect(p.claimSketch.update).not.toHaveBeenCalled();
  });

  it.each([1.5, 1.79, 8.01, 9, 250])(
    "refuses the save (400) for an out-of-range %s m ceiling, writing nothing",
    async (bad) => {
      p.claimSketch.findFirst.mockResolvedValueOnce(null);
      const res = await post([room({ ceilingHeightM: bad })]);
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(JSON.stringify(body)).toContain("between 1.8 m and 8 m");
      expect(JSON.stringify(body)).toContain("Lounge");
      expect(p.claimSketch.create).not.toHaveBeenCalled();
      expect(p.sketchRoom.create).not.toHaveBeenCalled();
    },
  );

  it.each([0, -2, "2.7", Number.NaN])(
    "stores null on create for an unusable (not a positive number) height %s",
    async (bad) => {
      p.claimSketch.findFirst.mockResolvedValueOnce(null);
      p.claimSketch.create.mockResolvedValueOnce({ id: "s_new" });
      await post([room({ ceilingHeightM: bad })]);
      expect(p.sketchRoom.create.mock.calls[0][0].data.heightM).toBeNull();
    },
  );

  it("the row follows the canvas: a save without a height clears the stored one", async () => {
    mockExistingSketch();
    await post([room({ ceilingHeightM: 0 })]);
    expect(p.sketchRoom.update.mock.calls[0][0].data.heightM).toBeNull();
  });

  it("refuses an out-of-range height on a measured polygon that is not typed as a room", async () => {
    p.claimSketch.findFirst.mockResolvedValueOnce(null);
    const res = await post([
      {
        type: "polygon",
        points: [
          { x: 0, y: 0 },
          { x: 400, y: 0 },
          { x: 400, y: 300 },
          { x: 0, y: 300 },
        ],
        data: { id: "poly-1", label: "Study", provenance: "operator_measured", ceilingHeightM: 12 },
      },
    ]);
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toContain("Study");
  });
});

describe("acceptance - 20 m2 room, 3.6 m measured ceiling", () => {
  const big = () => ({
    type: "polygon",
    points: [
      { x: 0, y: 0 },
      { x: 500, y: 0 },
      { x: 500, y: 400 },
      { x: 0, y: 400 },
    ],
    data: {
      type: "room",
      id: "room-1",
      label: "Hall",
      areaM2: 20,
      ceilingHeightM: 3.6,
    },
  });

  it("saved SketchRoom, derived metrics and the equipment/drying calculators all see 72 m3", async () => {
    p.claimSketch.findFirst.mockResolvedValueOnce(null);
    p.claimSketch.create.mockResolvedValueOnce({ id: "s_new" });
    await post([big()]);

    // The row as persisted; "reload" reads it back through the same select.
    const saved = p.sketchRoom.create.mock.calls[0][0].data;
    const reloaded = { areaM2: saved.areaM2, perimeterM: saved.perimeterM, heightM: saved.heightM };
    expect(reloaded).toEqual({ areaM2: 20, perimeterM: 18, heightM: 3.6 });

    const volume = volumeM3(metricsFromSketchRoom(reloaded));
    expect(volume).toBe(72);

    const hepa72 = calculateHepaNegativeAir({ roomVolumeM3: volume!, containmentClass: "negative-pressure" });
    const hepaDefault = calculateHepaNegativeAir({ roomVolumeM3: 25, containmentClass: "negative-pressure" });
    expect(hepa72.hepaVacuumCount).toBe(3);
    expect(hepaDefault.hepaVacuumCount).toBe(1);

    const curve = (v: number) =>
      computeTargetCurve({
        initialMC: 30,
        materialType: "timber",
        category: "Category 1",
        waterClass: "Class 2",
        roomVolumeM3: v,
        dehumidifierCapacityLpd: 50,
      });
    expect(curve(volume!).effectiveK).toBeLessThan(curve(25).effectiveK);

    // Estimate: the canvas as saved, and the saved row as reloaded, bill the
    // same wall area (perimeter 18 m x 3.6 m = 64.8 m2) through the real extractor.
    const savedCanvas = JSON.parse(p.claimSketch.create.mock.calls[0][0].data.sketchData === undefined
      ? JSON.stringify({ scaleConfig: { pxPerMetre: 100 }, objects: [big()] })
      : JSON.stringify(p.claimSketch.create.mock.calls[0][0].data.sketchData));
    const walls = (floors: Parameters<typeof extractSketchEstimate>[0]) =>
      extractSketchEstimate(floors).lineItems.filter((l) => l.id.endsWith("-walls"));
    const fromCanvas = walls([{ floorLabel: "Ground", sketchData: savedCanvas }]);
    const fromRow = walls([
      { floorLabel: "Ground", sketchData: { objects: [] }, savedRooms: [{ ...reloaded, name: "Hall", provenance: "operator_measured" }] },
    ]);
    expect(fromRow).toHaveLength(1);
    expect(fromRow[0].quantity).toBeCloseTo(64.8, 1);
    expect(fromCanvas).toHaveLength(1);
    expect(fromCanvas[0].quantity).toBeCloseTo(64.8, 1);
  });

  it("an update after reload carries the same height", async () => {
    mockExistingSketch();
    await post([big()]);
    expect(p.sketchRoom.update.mock.calls[0][0].data.heightM).toBe(3.6);
  });
});
