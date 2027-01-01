/**
 * Return-visit round — drying-goal evaluation with permanent monitoring points
 * (release-gate findings on PR 2872):
 *  - a point whose material was cut out (REMOVED) leaves the current
 *    evaluation, so its last wet reading cannot block certification forever;
 *  - an unread ACTIVE or STOPPED point keeps the goal open.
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
  assertInspectionReadable: m.gate,
  writeWithinInspectionScope: vi.fn(async () => null),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    inspection: { findFirst: m.inspectionFindFirst, findUnique: async () => null },
    dryingGoalRecord: { findUnique: m.recordFindUnique },
    moistureReading: {
      findMany: async ({ where }: { where: { invalidatedAt?: null } }) =>
        ((await m.inspectionFindFirst())?.moistureReadings ?? []).filter(
          (r: { invalidatedAt: Date | null }) => where.invalidatedAt !== null || r.invalidatedAt === null,
        ),
    },
    moisturePoint: { findMany: m.findPoints },
    siteVisit: { findFirst: async () => null },
    sketchRoom: { findMany: async () => [] },
  },
}));

import { GET, PUT } from "../route";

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

/** The unaffected-area reading every sign-off needs. */
const reference = reading({ id: "r0", location: "Study", moistureLevel: 20, isBaseline: true, isMonitoringPoint: false });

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
        reference,
        reading({ id: "r1", moistureLevel: 45, pointId: "p_cut", point: { status: "REMOVED" } }),
        reading({ id: "r2", location: "Bedroom", moistureLevel: 8, pointId: "p_ok", point: { status: "ACTIVE" } }),
      ],
    });
    const r = await evaluate();
    expect(r.status).toBe(403); // all current points at target: only the owner certifies
  });

  it("while the same point is ACTIVE its wet reading keeps the goal in progress", async () => {
    m.inspectionFindFirst.mockResolvedValue({
      id: "insp_1",
      moistureReadings: [
        reference,
        reading({ id: "r1", moistureLevel: 45, pointId: "p_cut", point: { status: "ACTIVE" } }),
      ],
    });
    const r = await evaluate();
    expect(r.status).toBe(200);
    expect(r.body.status).toBe("IN_PROGRESS");
  });

  it.each(["ACTIVE", "STOPPED"])("names an unread %s point and keeps the goal open", async (status) => {
    m.findPoints.mockResolvedValue([
      { id: "p_ok", room: "Bedroom", position: null, material: "Drywall" },
      { id: "p_new", room: "Hallway", position: "north wall", material: "Drywall" },
    ]);
    m.inspectionFindFirst.mockResolvedValue({
      id: "insp_1",
      moistureReadings: [
        reference,
        reading({ id: "r1", location: "Bedroom", moistureLevel: 8, pointId: "p_ok", point: { status: "ACTIVE" } }),
        // Its only reading was invalidated: not a valid reading.
        reading({ id: "r2", moistureLevel: 8, pointId: "p_new", point: { status }, invalidatedAt: at }),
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

  it("leaves an invalidated reading out of the projected completion", async () => {
    const project = async (...rows: Array<Record<string, unknown>>) => {
      m.inspectionFindFirst.mockResolvedValue({ id: "insp_1", moistureReadings: rows.map(reading) });
      const res = await GET(new NextRequest("http://localhost/api/inspections/insp_1/drying-goal"), {
        params: Promise.resolve({ id: "insp_1" }),
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.targetCurve).toBeTruthy();
      return body.targetCurve;
    };
    const right = { id: "r2", moistureLevel: 12 };
    const wrong = { id: "r1", moistureLevel: 95 };
    const expected = await project(right);
    expect(await project(wrong, right)).not.toEqual(expected); // it counts while it stands
    expect(await project({ ...wrong, invalidatedAt: at }, right)).toEqual(expected);
  });
});
