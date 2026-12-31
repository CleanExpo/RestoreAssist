/**
 * RA-9240: GET /drying-goal hands the projection every reading's unit, reference
 * and voided state, and refuses to estimate from a history the limit cut short.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const m = vi.hoisted(() => ({ readings: vi.fn(), record: vi.fn() }));
vi.mock("next-auth", () => ({ getServerSession: async () => ({ user: { id: "u1" } }) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/auth/assert-tenancy", () => ({
  assertInspectionReadable: async () => ({ ok: true, data: {} }),
  assertInspectionAssignedWrite: vi.fn(),
  writeWithinInspectionScope: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    moistureReading: { findMany: m.readings },
    dryingGoalRecord: { findUnique: m.record },
  },
}));
vi.mock("@/lib/moisture/drying-history-limit", async (importActual) => {
  const actual = await importActual<typeof import("@/lib/moisture/drying-history-limit")>();
  return {
    ...actual,
    dryingHistoryTake: () => actual.dryingHistoryTake(2),
    dryingHistory: <T,>(rows: readonly T[]) => actual.dryingHistory(rows, 2),
  };
});

import { GET } from "../route";

const reading = (surfaceType: string, moistureLevel: number, unit: string | null = null) => ({
  location: "Lounge",
  surfaceType,
  moistureLevel,
  unit,
  isBaseline: false,
  invalidatedAt: null,
  recordedAt: new Date("2026-12-01T00:00:00Z"),
});

async function get(rows: unknown[]) {
  m.readings.mockResolvedValue(rows);
  const res = await GET(new NextRequest("http://localhost/api/inspections/i1/drying-goal"), {
    params: Promise.resolve({ id: "i1" }),
  });
  expect(res.status).toBe(200);
  return res.json();
}

beforeEach(() => {
  m.record.mockResolvedValue({
    targetCategory: "Category 2",
    targetClass: "Class 2",
    materialTargets: { timber: 14 },
  });
});

describe("GET /drying-goal projection (RA-9240)", () => {
  it("projects a material to its stored target and names it", async () => {
    const body = await get([reading("timber", 45)]);
    expect(body.projectionStatus).toBe("projected");
    expect(body.targetCurve.finalMC).toBe(14);
    expect(body.projectedCompletion.surfaceType).toBe("timber");
  });

  it("asks for the fields the rule needs, without voided readings", async () => {
    await get([]);
    const args = m.readings.mock.calls.at(-1)![0];
    expect(args.where).toEqual({ inspectionId: "i1", invalidatedAt: null });
    expect(args.select).toMatchObject({ unit: true, isBaseline: true, invalidatedAt: true, location: true });
    expect(args.take).toBe(3);
  });

  it("gives no estimate when the limit cut the history short", async () => {
    const body = await get([reading("timber", 45), reading("timber", 44), reading("timber", 43)]);
    expect(body).toMatchObject({
      targetCurve: null,
      projectedCompletion: null,
      projectionStatus: "not_enough_evidence",
    });
  });

  it("gives no estimate from a humidity reading", async () => {
    const body = await get([reading("timber", 55, "RH")]);
    expect(body).toMatchObject({ targetCurve: null, projectionStatus: "no_data" });
  });
});
