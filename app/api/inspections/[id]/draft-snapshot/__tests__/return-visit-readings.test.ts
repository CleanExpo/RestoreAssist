/**
 * Return-visit round: the NIR form never changes or removes a reading taken
 * on a permanent monitoring point. The visit's round owns it (Astra review of
 * #2872). An unchanged resubmission still saves; only a new place on the plan
 * is written to it, never its measurement or role.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { expectRefused } from "@/tests/helpers/expect-refused";

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/pulse/notify-client-change", () => ({
  notifyClientDryingChange: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));

const db = vi.hoisted(() => {
  const tx = {
    inspection: { updateMany: vi.fn() },
    environmentalData: { deleteMany: vi.fn(), create: vi.fn(), updateMany: vi.fn() },
    moistureReading: { deleteMany: vi.fn(), createMany: vi.fn(), updateMany: vi.fn() },
    affectedArea: { deleteMany: vi.fn(), createMany: vi.fn(), updateMany: vi.fn() },
    scopeItem: { deleteMany: vi.fn(), createMany: vi.fn() },
    waterDamageClassification: { upsert: vi.fn() },
    auditLog: { create: vi.fn() },
    classification: {
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
      deleteMany: vi.fn(),
    },
  };
  return {
    tx,
    resolveInspectionWrite: vi.fn(),
    inspectionFindUnique: vi.fn(),
    readingFindMany: vi.fn(),
    readingFindFirst: vi.fn(),
    environmentalFindMany: vi.fn(),
    environmentalFindFirst: vi.fn(),
    transaction: vi.fn(),
  };
});

vi.mock("@/lib/auth/assert-tenancy", () => ({
  resolveInspectionWrite: db.resolveInspectionWrite,
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    inspection: { findUnique: db.inspectionFindUnique },
    affectedArea: { findMany: vi.fn().mockResolvedValue([]) },
    sketchRoom: { findMany: vi.fn().mockResolvedValue([]) },
    moistureReading: {
      findMany: db.readingFindMany,
      findFirst: db.readingFindFirst,
    },
    environmentalData: {
      findMany: db.environmentalFindMany,
      findFirst: db.environmentalFindFirst,
    },
    $transaction: db.transaction,
  },
}));

import { getServerSession } from "next-auth";
import { PUT } from "../route";

/** A reading taken on a return visit's round: it belongs to a point. */
const POINT_READING = {
  id: "mr_point",
  evidenceItemId: null,
  pointId: "pt_1",
  location: "Hallway · north wall",
  surfaceType: "Plasterboard",
  moistureLevel: 21,
  depth: "Surface",
  isBaseline: false,
  isMonitoringPoint: true,
};
/** A reading written from a signed capture: it carries the evidence link. */
const SIGNED_READING = {
  id: "mr_signed",
  evidenceItemId: "ev_1",
  location: "Kitchen north wall",
  surfaceType: "Plasterboard",
  moistureLevel: 18.4,
  depth: "Surface",
};
/** A reading typed into the NIR form: no link, free to edit. */
const UNSIGNED_READING = {
  id: "mr_plain",
  evidenceItemId: null,
  location: "Hall",
  surfaceType: "Timber",
  moistureLevel: 12,
  depth: "Surface",
};
const SIGNED_AMBIENT = {
  id: "env_signed",
  evidenceItemId: "ev_2",
  ambientTemperature: 22.5,
  humidityLevel: 68,
  location: "Lounge",
};

const asSent = (row: typeof SIGNED_READING | typeof UNSIGNED_READING) => ({
  id: row.id,
  location: row.location,
  surfaceType: row.surfaceType,
  moistureLevel: row.moistureLevel,
  depth: row.depth,
});

function save(body: Record<string, unknown>) {
  return PUT(
    new NextRequest("http://localhost/api/inspections/insp_1/draft-snapshot", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        environmentalData: null,
        moistureReadings: [],
        affectedAreas: [],
        scopeItems: [],
        baseIds: { moistureReadings: [] },
        ...body,
      }),
    }),
    { params: Promise.resolve({ id: "insp_1" }) },
  );
}

const nothingWritten = () => {
  expect(db.transaction).not.toHaveBeenCalled();
  expect(db.tx.moistureReading.updateMany).not.toHaveBeenCalled();
  expect(db.tx.moistureReading.deleteMany).not.toHaveBeenCalled();
  expect(db.tx.environmentalData.updateMany).not.toHaveBeenCalled();
  expect(db.tx.environmentalData.deleteMany).not.toHaveBeenCalled();
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getServerSession).mockResolvedValue({ user: { id: "user_1" } } as never);
  db.resolveInspectionWrite.mockResolvedValue({
    ok: true,
    data: {
      inspectionWhere: { id: "insp_1" },
      inspectionManyWhere: { id: "insp_1" },
      childInspectionFilter: undefined,
    },
  });
  db.inspectionFindUnique.mockResolvedValue({ id: "insp_1", status: "DRAFT" });
  db.readingFindMany.mockResolvedValue([]);
  db.readingFindFirst.mockResolvedValue(null);
  db.environmentalFindMany.mockResolvedValue([]);
  db.environmentalFindFirst.mockResolvedValue(null);
  db.tx.inspection.updateMany.mockResolvedValue({ count: 1 });
  db.tx.moistureReading.updateMany.mockResolvedValue({ count: 1 });
  db.tx.environmentalData.updateMany.mockResolvedValue({ count: 1 });
  db.transaction.mockImplementation(
    async (callback: (client: typeof db.tx) => unknown) => callback(db.tx),
  );
});

const sentPoint = {
  id: POINT_READING.id,
  location: POINT_READING.location,
  surfaceType: POINT_READING.surfaceType,
  moistureLevel: POINT_READING.moistureLevel,
  depth: POINT_READING.depth,
};

describe("the NIR form and a return-visit reading", () => {
  it("refuses a save that changes the reading, and writes nothing", async () => {
    db.readingFindMany.mockResolvedValue([POINT_READING]);
    const response = await save({
      moistureReadings: [{ ...sentPoint, moistureLevel: 14 }],
      baseIds: { moistureReadings: ["mr_point"] },
    });
    await expectRefused(response, 409, /was taken on a return visit\. Change it in that visit's round/);
    nothingWritten();
  });

  it("refuses a save that would remove it, and writes nothing", async () => {
    // The signed-row check finds nothing; the point check finds this one.
    db.readingFindFirst.mockImplementation(async ({ where }: { where: Record<string, unknown> }) =>
      "pointId" in where ? { location: POINT_READING.location } : null,
    );
    const response = await save({ moistureReadings: [], baseIds: { moistureReadings: ["mr_point"] } });
    await expectRefused(response, 409, /was taken on a return visit and can't be removed here/);
    nothingWritten();
  });

  it("refuses a save that changes the reading's role, and writes nothing", async () => {
    db.readingFindMany.mockResolvedValue([POINT_READING]);
    const response = await save({
      moistureReadings: [{ ...sentPoint, isBaseline: true }],
      baseIds: { moistureReadings: ["mr_point"] },
    });
    await expectRefused(response, 409, /was taken on a return visit\. Change it in that visit's round/);
    nothingWritten();
  });

  it("saves a moved pin on the reading, and nothing else about it", async () => {
    db.readingFindMany.mockResolvedValue([POINT_READING]);
    const response = await save({
      moistureReadings: [{ ...sentPoint, isBaseline: false, isMonitoringPoint: true, mapX: 0.5, mapY: 0.25 }],
      baseIds: { moistureReadings: ["mr_point"] },
    });
    expect(response.status).toBe(200);
    expect(db.tx.moistureReading.updateMany.mock.calls).toEqual([
      [{ where: { id: "mr_point", inspectionId: "insp_1", pointId: { not: null } }, data: { mapX: 0.5, mapY: 0.25 } }],
    ]);
  });

  it("saves an unchanged resubmission without writing to the reading", async () => {
    db.readingFindMany.mockResolvedValue([POINT_READING, UNSIGNED_READING]);
    const response = await save({
      moistureReadings: [sentPoint, asSent(UNSIGNED_READING)],
      baseIds: { moistureReadings: ["mr_point", "mr_plain"] },
    });
    expect(response.status).toBe(200);
    const updated = db.tx.moistureReading.updateMany.mock.calls.map((c) => c[0].where.id);
    expect(updated).toEqual(["mr_plain"]);
    // The plain reading's update is conditional on it still having no point.
    expect(db.tx.moistureReading.updateMany.mock.calls[0][0].where).toMatchObject({ pointId: null });
  });

  it("an unchanged reading with '&' in its location still saves (no false refusal)", async () => {
    // The round stores text as typed; this form would encode "&" as "&amp;".
    const amp = { ...POINT_READING, location: "Kitchen & Dining · O'Brien wall" };
    db.readingFindMany.mockResolvedValue([amp]);
    const response = await save({
      moistureReadings: [{ ...sentPoint, location: amp.location }],
      baseIds: { moistureReadings: ["mr_point"] },
    });
    expect(response.status).toBe(200);
    expect(db.tx.moistureReading.updateMany).not.toHaveBeenCalled();
  });

  it("the delete can never reach a point's reading", async () => {
    db.readingFindMany.mockResolvedValue([]);
    const response = await save({ moistureReadings: [], baseIds: { moistureReadings: ["mr_plain"] } });
    expect(response.status).toBe(200);
    expect(db.tx.moistureReading.deleteMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: { in: ["mr_plain"] }, pointId: null, evidenceItemId: null }),
    });
  });
});
