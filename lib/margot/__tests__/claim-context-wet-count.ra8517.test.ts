import { describe, expect, it } from "vitest";
import { loadClaimContext } from "@/lib/margot/claim-context";

// RA-8517 item 6: Margot's claim context counted "wet" readings with a fixed
// 15%, which names no source and ignores the job's reference readings. It now
// asks the drying-goal owner (reference reading first, else the guide value).

type Row = {
  id: string;
  location: string;
  surfaceType: string;
  moistureLevel: number;
  unit: string | null;
  isBaseline: boolean;
  isMonitoringPoint: boolean;
  invalidatedAt: null;
  recordedAt: Date;
  createdAt: Date;
};

const at = (d: string) => new Date(`2026-11-${d}T09:00:00Z`);

function row(p: Partial<Row> & Pick<Row, "id" | "location" | "surfaceType" | "moistureLevel">): Row {
  return {
    unit: null,
    isBaseline: false,
    isMonitoringPoint: true,
    invalidatedAt: null,
    recordedAt: at("20"),
    createdAt: at("20"),
    ...p,
  };
}

function prismaWith(readings: Row[]) {
  return {
    inspection: {
      findFirst: async () => ({
        id: "insp-1",
        status: "IN_PROGRESS",
        claimType: "WATER",
        claimNumber: "C-1",
        clientId: "client-1",
        report: { incidentDate: at("15"), waterCategory: "1" },
      }),
    },
    moistureReading: {
      findMany: async (q: { where: { pointId: unknown } }) =>
        q.where.pointId === null ? readings : [],
    },
    moisturePoint: { count: async () => 0 },
    waterDamageClassification: {
      findUnique: async () => ({ waterCategory: "1", damageClass: "2" }),
    },
    report: {},
  } as never;
}

describe("loadClaimContext wetReadingCount (RA-8517 item 6)", () => {
  it("counts a reading above the job's reference reading even when it is under 15%", async () => {
    const ctx = await loadClaimContext(
      prismaWith([
        row({ id: "b1", location: "Spare room", surfaceType: "timber", moistureLevel: 11, isBaseline: true, isMonitoringPoint: false, recordedAt: at("18"), createdAt: at("18") }),
        row({ id: "m1", location: "Hall", surfaceType: "timber", moistureLevel: 14 }),
      ]),
      { inspectionId: "insp-1" },
    );
    expect(ctx?.wetReadingCount).toBe(1);
  });

  it("does not count a plasterboard reading at or below its guide value", async () => {
    // Guide for plasterboard: 1.5%. Under the old fixed 15% this was also dry;
    // the clean twin shows the owner and the old number agree here.
    const ctx = await loadClaimContext(
      prismaWith([row({ id: "m1", location: "Wall", surfaceType: "plasterboard", moistureLevel: 1.2 })]),
      { inspectionId: "insp-1" },
    );
    expect(ctx?.wetReadingCount).toBe(0);
  });

  it("counts a plasterboard reading above its guide value even when it is under 15%", async () => {
    const ctx = await loadClaimContext(
      prismaWith([row({ id: "m1", location: "Wall", surfaceType: "plasterboard", moistureLevel: 8 })]),
      { inspectionId: "insp-1" },
    );
    expect(ctx?.wetReadingCount).toBe(1);
  });

  it("does not count a timber reading at or below its reference, even above 15%", async () => {
    const ctx = await loadClaimContext(
      prismaWith([
        row({ id: "b1", location: "Spare room", surfaceType: "timber", moistureLevel: 17, isBaseline: true, isMonitoringPoint: false, recordedAt: at("18"), createdAt: at("18") }),
        row({ id: "m1", location: "Hall", surfaceType: "timber", moistureLevel: 16 }),
      ]),
      { inspectionId: "insp-1" },
    );
    expect(ctx?.wetReadingCount).toBe(0);
  });
});

describe("loadClaimContext with permanent monitoring points (PR 2872 release gate)", () => {
  it("counts points from the point table and asks for exactly one newest reading per point, in a fixed order", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const prisma = {
      inspection: {
        findFirst: async () => ({ id: "insp-1", status: "IN_PROGRESS", claimType: "WATER", claimNumber: "C-1", clientId: "c", report: { incidentDate: at("15") } }),
      },
      moistureReading: {
        findMany: async (q: Record<string, unknown>) => {
          calls.push(q);
          const where = q.where as { pointId: unknown };
          if (where.pointId === null) {
            return [row({ id: "b1", location: "Spare", surfaceType: "timber", moistureLevel: 10, isBaseline: true, isMonitoringPoint: false })];
          }
          // Newest reading of each of 2 points (whatever the visit count).
          return [
            { ...row({ id: "p1r9", location: "Hall", surfaceType: "timber", moistureLevel: 30 }), pointId: "p1" },
            { ...row({ id: "p2r9", location: "Hall", surfaceType: "timber", moistureLevel: 9 }), pointId: "p2" },
          ];
        },
      },
      moisturePoint: { count: async () => 3 },
      waterDamageClassification: { findUnique: async () => ({ waterCategory: "1", damageClass: "2" }) },
      report: {},
    } as never;
    const ctx = await loadClaimContext(prisma, { inspectionId: "insp-1" });
    // 3 permanent points (one not yet read) and no point-less monitoring spots.
    expect(ctx?.monitoringPointCount).toBe(3);
    // Two points in one room on one material stay separate: p1 wet, p2 dry.
    expect(ctx?.wetReadingCount).toBe(1);
    const pointQuery = calls.find((c) => (c.where as { pointId: unknown }).pointId !== null)!;
    expect(pointQuery).toMatchObject({
      distinct: ["pointId"],
      orderBy: [{ pointId: "asc" }, { recordedAt: "desc" }, { id: "desc" }],
      where: { point: { status: { not: "REMOVED" } } },
    });
    expect(pointQuery.take).toBeUndefined(); // no sample cap that can drop points
  });
});
