import { describe, expect, it } from "vitest";
import { loadClaimContext, moistureFacts } from "@/lib/margot/claim-context";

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

function prismaWith(readings: Row[], materialTargets?: Record<string, number>) {
  return {
    inspection: {
      findFirst: async () => ({
        id: "insp-1",
        status: "IN_PROGRESS",
        claimType: "WATER",
        claimNumber: "C-1",
        clientId: "client-1",
        report: { incidentDate: at("15"), waterCategory: "1" },
        dryingGoalRecord: materialTargets ? { materialTargets } : null,
      }),
    },
    moistureReading: { findMany: async () => readings },
    waterDamageClassification: {
      findUnique: async () => ({ waterCategory: "1", damageClass: "2" }),
    },
    report: {},
  } as never;
}

describe("moistureFacts (RA-8804)", () => {
  it("counts only moisture readings, and never a baseline as a monitoring point", () => {
    const fact = (unit: string | null, isBaseline: boolean, isMonitoringPoint: boolean) => ({
      unit,
      isBaseline,
      isMonitoringPoint,
    });
    expect(moistureFacts([fact("RH", true, false), fact("CELSIUS", false, true)])).toEqual({
      baselineCaptured: false,
      monitoringPointCount: 0,
    });
    expect(moistureFacts([fact(null, true, true), fact("WME", false, true)])).toEqual({
      baselineCaptured: true,
      monitoringPointCount: 1,
    });
  });
});

describe("loadClaimContext wetReadingCount (RA-8517 item 6)", () => {
  it("asks for every reading and counts a point once however often it is read (RA-8804)", async () => {
    const asked: unknown[] = [];
    const prisma = prismaWith([
      row({ id: "m1", location: "Hall", surfaceType: "timber", moistureLevel: 30, recordedAt: at("18") }),
      row({ id: "m2", location: "Hall", surfaceType: "timber", moistureLevel: 28 }),
    ]) as { moistureReading: { findMany: (args?: unknown) => unknown } };
    const { findMany } = prisma.moistureReading;
    prisma.moistureReading.findMany = (args) => (asked.push(args), findMany());
    const ctx = await loadClaimContext(prisma as never, { inspectionId: "insp-1" });
    expect(ctx).toMatchObject({ wetReadingCount: 1, monitoringPointCount: 1 });
    expect(asked).toHaveLength(1);
    expect(asked[0]).not.toHaveProperty("take");
  });

  it("ignores humidity and temperature readings (RA-8804)", async () => {
    const ctx = await loadClaimContext(
      prismaWith([
        row({ id: "m1", location: "Hall", surfaceType: "timber", moistureLevel: 30, recordedAt: at("18") }),
        row({ id: "m2", location: "Hall", surfaceType: "timber", moistureLevel: 10, unit: "CELSIUS" }),
        row({ id: "b1", location: "Spare room", surfaceType: "timber", moistureLevel: 70, unit: "RH", isBaseline: true }),
      ]),
      { inspectionId: "insp-1" },
    );
    expect(ctx).toMatchObject({ wetReadingCount: 1, baselineCaptured: false, monitoringPointCount: 1 });
  });

  it("counts a reading above the goal set for the job (RA-8804)", async () => {
    const hall = [row({ id: "m1", location: "Hall", surfaceType: "timber", moistureLevel: 10 })];
    const wet = async (goals?: Record<string, number>) =>
      (await loadClaimContext(prismaWith(hall, goals), { inspectionId: "insp-1" }))?.wetReadingCount;
    expect(await wet()).toBe(0);
    expect(await wet({ Timber: 9 })).toBe(1);
  });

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

  it("reports a point it can't compare as unresolved, not as dry (RA-8804)", async () => {
    const ctx = await loadClaimContext(
      prismaWith([
        row({ id: "b1", location: "Spare room", surfaceType: "timber", moistureLevel: 18, unit: "WME", isBaseline: true }),
        row({ id: "m1", location: "Hall", surfaceType: "timber", moistureLevel: 5, unit: "PERCENT_MC" }),
      ]),
      { inspectionId: "insp-1" },
    );
    expect(ctx).toMatchObject({ wetReadingCount: 0, unresolvedReadingCount: 1 });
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
