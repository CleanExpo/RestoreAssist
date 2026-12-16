/**
 * Return-visit round — drying-goal evaluation with permanent monitoring points
 * (release-gate findings on PR 2872):
 *  - a point whose material was cut out (REMOVED) leaves the current
 *    evaluation, so its last wet reading cannot block certification forever;
 *  - a point's own dry target is honoured when it is stricter than the
 *    material's goal.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const m = vi.hoisted(() => ({
  session: vi.fn(),
  gate: vi.fn(),
  inspectionFindFirst: vi.fn(),
  recordFindUnique: vi.fn(),
  findPoints: vi.fn(),
}));

vi.mock("next-auth", () => ({ getServerSession: m.session }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/auth/assert-tenancy", () => ({
  assertInspectionAssignedWrite: m.gate,
  writeWithinInspectionScope: vi.fn(async () => null),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    inspection: { findFirst: m.inspectionFindFirst },
    dryingGoalRecord: { findUnique: m.recordFindUnique },
    moistureReading: {
      findMany: async () => (await m.inspectionFindFirst())?.moistureReadings ?? [],
    },
    moisturePoint: { findMany: m.findPoints },
    siteVisit: { findFirst: async () => null },
  },
}));

import { PUT } from "../route";
import { chartReadingGoal, dryingGoalBasisText, evaluateDryingGoal, moistureRowGoal } from "@/lib/iicrc-dry-standards";

const SCOPE = { id: "insp_1" };
const at = new Date("2026-12-10T00:00:00Z");
const reading = (p: Record<string, unknown>) => ({
  location: "Hall",
  surfaceType: "Drywall",
  isBaseline: false,
  isMonitoringPoint: true,
  unit: null,
  invalidatedAt: null,
  recordedAt: at,
  createdAt: at,
  pointId: null,
  point: null,
  ...p,
});

// Evaluate as the assigned technician: a met goal answers 403 ("the owner
// certifies"), an unmet one 200 IN_PROGRESS. Nothing is written either way.
const evaluate = async () => {
  const res = await PUT(
    new NextRequest("http://localhost/api/inspections/insp_1/drying-goal", {
      method: "PUT",
      body: "{}",
      headers: { "content-type": "application/json" },
    }),
    { params: Promise.resolve({ id: "insp_1" }) },
  );
  return { status: res.status, body: await res.json() };
};

beforeEach(() => {
  vi.resetAllMocks();
  m.findPoints.mockResolvedValue([]);
  m.session.mockResolvedValue({ user: { id: "tech_1" } });
  m.gate.mockResolvedValue({
    ok: true,
    data: { inspectionWhere: SCOPE, inspectionManyWhere: SCOPE, childInspectionFilter: undefined, viaAssignment: true },
  });
  m.recordFindUnique.mockResolvedValue({
    inspectionId: "insp_1",
    goalAchieved: false,
    materialTargets: { Drywall: 20 },
    startedAt: new Date("2026-12-01T00:00:00Z"),
  });
});

describe("drying goal with monitoring points", () => {
  it("a REMOVED point's last wet reading no longer blocks the goal", async () => {
    m.inspectionFindFirst.mockResolvedValue({
      id: "insp_1",
      moistureReadings: [
        reading({ id: "r1", moistureLevel: 45, pointId: "p_cut", point: { status: "REMOVED", dryTarget: null } }),
        reading({ id: "r2", location: "Bedroom", moistureLevel: 8, pointId: "p_ok", point: { status: "ACTIVE", dryTarget: null } }),
      ],
    });
    const r = await evaluate();
    expect(r.status).toBe(403); // all current points at target: only the owner certifies
  });

  it("while the same point is ACTIVE its wet reading keeps the goal in progress", async () => {
    m.inspectionFindFirst.mockResolvedValue({
      id: "insp_1",
      moistureReadings: [
        reading({ id: "r1", moistureLevel: 45, pointId: "p_cut", point: { status: "ACTIVE", dryTarget: null } }),
      ],
    });
    const r = await evaluate();
    expect(r.status).toBe(200);
    expect(r.body.status).toBe("IN_PROGRESS");
  });

  it("a point's own stricter dry target is honoured", async () => {
    // 15 is under the material goal of 20, but above the point's target of 12.
    m.inspectionFindFirst.mockResolvedValue({
      id: "insp_1",
      moistureReadings: [
        reading({ id: "r1", moistureLevel: 15, pointId: "p1", point: { status: "ACTIVE", dryTarget: 12 } }),
      ],
    });
    const r = await evaluate();
    expect(r.body.status).toBe("IN_PROGRESS");
    expect(r.body.failingReadings[0]).toMatchObject({ moistureLevel: 15, target: 12, basis: "point" });
  });

  it("a looser point target never relaxes the material goal", async () => {
    m.inspectionFindFirst.mockResolvedValue({
      id: "insp_1",
      moistureReadings: [
        reading({ id: "r1", moistureLevel: 25, pointId: "p1", point: { status: "ACTIVE", dryTarget: 30 } }),
      ],
    });
    const r = await evaluate();
    expect(r.body.status).toBe("IN_PROGRESS");
    expect(r.body.failingReadings[0]).toMatchObject({ target: 20 });
  });

  it.each(["ACTIVE", "STOPPED"])("names an unread %s point and keeps the goal open", async (status) => {
    m.findPoints.mockResolvedValue([
      { id: "p_ok", room: "Bedroom", position: null, material: "Drywall" },
      { id: "p_new", room: "Hallway", position: "north wall", material: "Drywall" },
    ]);
    m.inspectionFindFirst.mockResolvedValue({
      id: "insp_1",
      moistureReadings: [
        reading({ id: "r1", location: "Bedroom", moistureLevel: 8, pointId: "p_ok", point: { status: "ACTIVE", dryTarget: null } }),
        // Its only reading was invalidated: not a valid reading.
        reading({ id: "r2", moistureLevel: 8, pointId: "p_new", point: { status, dryTarget: null }, invalidatedAt: at }),
      ],
    });
    const r = await evaluate();
    expect(r.status).toBe(200);
    expect(r.body.status).toBe("IN_PROGRESS");
    expect(m.findPoints).toHaveBeenCalledWith(expect.objectContaining({
      where: { inspectionId: "insp_1", status: { in: ["ACTIVE", "STOPPED"] } },
    }));
    expect(r.body.message).toContain("Hallway (north wall)");
    expect(r.body.unreadPoints).toEqual([{ id: "p_new", room: "Hallway", position: "north wall" }]);
  });
});

describe("a point's own target, as reports state it", () => {
  it("lists each basis once in reference, point, guide order", () => {
    const row = { location: "Hall", surfaceType: "timber", moistureLevel: 14, unit: null };
    const result = evaluateDryingGoal([
      { ...row, surfaceType: "plasterboard" },
      { ...row, pointTarget: 12 },
      row,
    ], {}, { timber: 16 });
    expect(result.bases).toEqual(["reference", "point", "guide"]);
  });

  it("charts honour stricter point targets and retain the chart guide otherwise", () => {
    const row = { surfaceType: "timber", moistureLevel: 14 };
    const point = { target: 12, basis: "point", status: "drying" };
    expect(chartReadingGoal(row, {}, undefined, 12)).toEqual(point);
    expect(chartReadingGoal(row, { timber: 16 }, undefined, 12)).toEqual(point);
    expect(chartReadingGoal(row, { timber: 12 }, undefined, 16).basis).toBe("reference");
    expect(chartReadingGoal(row, {}, "plasterboard", 30)).toMatchObject({ basis: "guide", target: 1.5 });
  });

  it("is a basis of its own, never called a reading from unaffected material", () => {
    expect(dryingGoalBasisText(["point"])).toBe("dry targets set by the technician for individual monitoring points");
    expect(dryingGoalBasisText(["point", "guide"])).not.toContain("unaffected like material");
    expect(dryingGoalBasisText(["reference", "guide"])).toBe(
      "the job's reference readings where recorded, and starting guide values (not a standard) for materials without one",
    );
  });

  it("report rows apply the stricter point target, as certification does", () => {
    const row = { surfaceType: "Drywall", moistureLevel: 15, isBaseline: false, unit: "%" };
    // Without a point target, 15 is under the drywall guide... with one of 12 it is above goal.
    const g = moistureRowGoal({ ...row, pointTarget: 12 }, {});
    expect(g).toMatchObject({ goalText: "≤12%", basis: "point" });
    expect(g.status).not.toBe("WITHIN GOAL"); // above the point's goal: never shown as within it
    expect(moistureRowGoal({ ...row, pointTarget: 99 }, {}).basis).not.toBe("point");
  });
});
