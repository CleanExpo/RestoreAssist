import { describe, expect, it } from "vitest";
import { loadClaimContext } from "@/lib/margot/claim-context";

// RA-8517 item 6: Margot's claim context counted "wet" readings with a fixed
// 15%, which names no source and ignores the job's reference readings. It now
// asks the drying-goal owner (reference reading first, else the guide value).
// PR 2872 release gate: permanent points (own dry target, REMOVED left out)
// and no row cap that can drop a baseline or an older location.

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
  pointId: string | null;
  point: { dryTarget: number | null; status: string } | null;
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
    pointId: null,
    point: null,
    ...p,
  };
}

type Query = {
  where: Record<string, unknown>;
  distinct?: string[];
  orderBy?: Array<Record<string, "asc" | "desc">>;
  take?: number;
};

/** A small stand-in for the database: where, orderBy, distinct, as Prisma applies them. */
function run(rows: Row[], q: Query): Row[] {
  const w = q.where;
  let out = rows.filter((r) => {
    if ("isBaseline" in w && r.isBaseline !== w.isBaseline) return false;
    if ("isMonitoringPoint" in w && r.isMonitoringPoint !== w.isMonitoringPoint) return false;
    if (w.pointId === null && r.pointId !== null) return false;
    if (w.pointId && typeof w.pointId === "object" && r.pointId === null) return false;
    if (w.point && r.point?.status === "REMOVED") return false;
    return true;
  });
  for (const o of [...(q.orderBy ?? [])].reverse()) {
    const [k, dir] = Object.entries(o)[0] as [keyof Row, "asc" | "desc"];
    out = [...out].sort((a, b) => {
      const x = a[k] instanceof Date ? (a[k] as Date).getTime() : String(a[k]);
      const y = b[k] instanceof Date ? (b[k] as Date).getTime() : String(b[k]);
      return (x < y ? -1 : x > y ? 1 : 0) * (dir === "asc" ? 1 : -1);
    });
  }
  if (q.distinct) {
    const seen = new Set<string>();
    out = out.filter((r) => {
      const key = q.distinct!.map((k) => String(r[k as keyof Row])).join("|");
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }
  return q.take ? out.slice(0, q.take) : out;
}

function prismaWith(readings: Row[], pointCount = 0, calls: Query[] = []) {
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
      findMany: async (q: Query) => {
        calls.push(q);
        return run(readings, q);
      },
    },
    moisturePoint: { count: async () => pointCount },
    waterDamageClassification: {
      findUnique: async () => ({ waterCategory: "1", damageClass: "2" }),
    },
    report: {},
  } as never;
}

const baseline = (p: Partial<Row> & Pick<Row, "id" | "moistureLevel">) =>
  row({ location: "Spare room", surfaceType: "timber", isBaseline: true, isMonitoringPoint: false, recordedAt: at("18"), createdAt: at("18"), ...p });

describe("loadClaimContext wetReadingCount (RA-8517 item 6)", () => {
  it("counts a reading above the job's reference reading even when it is under 15%", async () => {
    const ctx = await loadClaimContext(
      prismaWith([baseline({ id: "b1", moistureLevel: 11 }), row({ id: "m1", location: "Hall", surfaceType: "timber", moistureLevel: 14 })]),
      { inspectionId: "insp-1" },
    );
    expect(ctx?.wetReadingCount).toBe(1);
  });

  it("does not count a plasterboard reading at or below its guide value", async () => {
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
      prismaWith([baseline({ id: "b1", moistureLevel: 17 }), row({ id: "m1", location: "Hall", surfaceType: "timber", moistureLevel: 16 })]),
      { inspectionId: "insp-1" },
    );
    expect(ctx?.wetReadingCount).toBe(0);
  });
});

describe("loadClaimContext with permanent monitoring points (PR 2872 release gate)", () => {
  it("applies a point's own stricter dry target, as certification does", async () => {
    // Timber 15%: under the timber guide, but above this point's target of 12%.
    const ctx = await loadClaimContext(
      prismaWith(
        [row({ id: "p1r1", location: "Hall", surfaceType: "timber", moistureLevel: 15, pointId: "p1", point: { dryTarget: 12, status: "ACTIVE" } })],
        1,
      ),
      { inspectionId: "insp-1" },
    );
    expect(ctx?.wetReadingCount).toBe(1);
  });

  it("one newest reading per point; two points in one room stay separate; REMOVED left out", async () => {
    const ctx = await loadClaimContext(
      prismaWith(
        [
          row({ id: "p1r1", location: "Hall", surfaceType: "timber", moistureLevel: 30, pointId: "p1", point: { dryTarget: null, status: "ACTIVE" }, recordedAt: at("10") }),
          row({ id: "p1r2", location: "Hall", surfaceType: "timber", moistureLevel: 9, pointId: "p1", point: { dryTarget: null, status: "ACTIVE" }, recordedAt: at("12") }),
          row({ id: "p2r1", location: "Hall", surfaceType: "timber", moistureLevel: 30, pointId: "p2", point: { dryTarget: null, status: "ACTIVE" } }),
          row({ id: "p3r1", location: "Hall", surfaceType: "timber", moistureLevel: 40, pointId: "p3", point: { dryTarget: null, status: "REMOVED" } }),
        ],
        2,
      ),
      { inspectionId: "insp-1" },
    );
    expect(ctx?.wetReadingCount).toBe(1); // p1 dried (newest 9), p2 wet, p3 removed
    expect(ctx?.monitoringPointCount).toBe(2); // from the point table
  });

  it("no cap: a baseline and an old location behind 300 newer readings still count", async () => {
    const many = Array.from({ length: 300 }, (_, i) =>
      row({ id: `n${String(i).padStart(3, "0")}`, location: "Kitchen", surfaceType: "timber", moistureLevel: 10, recordedAt: at("25") }),
    );
    const calls: Query[] = [];
    const ctx = await loadClaimContext(
      prismaWith(
        [
          baseline({ id: "b1", moistureLevel: 11, recordedAt: at("01"), createdAt: at("01") }),
          row({ id: "old", location: "Laundry", surfaceType: "timber", moistureLevel: 14, recordedAt: at("02") }),
          ...many,
        ],
        0,
        calls,
      ),
      { inspectionId: "insp-1" },
    );
    expect(ctx?.baselineCaptured).toBe(true);
    expect(ctx?.missingFields).not.toContain("baselineReading");
    expect(ctx?.wetReadingCount).toBe(1); // Laundry 14 > reference 11; Kitchen 10 is dry
    expect(ctx?.monitoringPointCount).toBe(2); // Kitchen, Laundry
    expect(calls.every((c) => c.take === undefined)).toBe(true);
  });
});
