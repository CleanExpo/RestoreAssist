/**
 * Review P1 on PR 2899: the day-by-day drying loader ran inside Promise.all
 * with no catch, so one loader error failed the whole portal API and the
 * homeowner saw nothing. A drying failure must degrade only that section,
 * and must say it is unavailable rather than look like "no readings yet".
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const loader = vi.hoisted(() => ({ fn: vi.fn() }));

vi.mock("@/lib/portal/drying-progress", () => ({
  loadPortalDryingProgress: loader.fn,
}));
vi.mock("@/lib/rate-limiter", () => ({
  applyRateLimit: vi.fn(async () => null),
}));
vi.mock("@/lib/portal-token", () => ({
  verifyPortalToken: vi.fn(() => ({ inspectionId: "insp_1" })),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    inspection: {
      findUnique: vi.fn(async () => ({
        inspectionNumber: "INS-1",
        propertyAddress: "1 Test St",
        technicianName: "Tech",
        inspectionDate: new Date("2026-11-01T00:00:00Z"),
        status: "DRYING",
        affectedAreas: [{ id: "area_1", roomZoneId: "Kitchen" }],
        scopeItems: [{ id: "s_1" }],
        report: { status: "COMPLETED", id: "r_1" },
      })),
    },
    affectedArea: { count: vi.fn(async () => 1) },
    scopeItem: { count: vi.fn(async () => 1) },
    moistureReading: {
      count: vi.fn(async () => 3),
      findFirst: vi.fn(async () => ({
        recordedAt: new Date("2026-11-02T00:00:00Z"),
      })),
    },
  },
}));

import { GET } from "../route";

const params = { params: Promise.resolve({ token: "tok" }) };
const req = () => new NextRequest("http://localhost/api/portal/tok");

beforeEach(() => {
  loader.fn.mockReset();
  vi.spyOn(console, "error").mockImplementation(() => {});
});

describe("portal API when the drying loader fails", () => {
  it("still returns every other section and marks drying progress unavailable", async () => {
    loader.fn.mockRejectedValue(new Error("db timeout"));
    const res = await GET(req(), params);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.inspectionNumber).toBe("INS-1");
    expect(body.affectedAreas).toEqual([{ id: "area_1", roomZoneId: "Kitchen" }]);
    expect(body.scopeItems).toHaveLength(1);
    expect(body.progressChecks.completedCheckCount).toBe(3);
    expect(body.reportReady).toBe(true);
    // Unavailable, never an empty list that reads as "no drying yet".
    expect(body.dryingProgress).toBeNull();
    expect(body.dryingProgressAvailable).toBe(false);
    // The failure is logged, not swallowed.
    expect(console.error).toHaveBeenCalled();
  });

  it("marks drying progress available when the loader succeeds", async () => {
    loader.fn.mockResolvedValue([]);
    const res = await GET(req(), params);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.dryingProgress).toEqual([]);
    expect(body.dryingProgressAvailable).toBe(true);
  });
});
