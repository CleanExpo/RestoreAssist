import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const readingsQuery = vi.hoisted(() => vi.fn());
vi.mock("@/lib/rate-limiter", () => ({
  applyRateLimit: vi.fn(async () => null),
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
      findMany: readingsQuery,
      count: vi.fn(async () => 3),
      findFirst: vi.fn(async () => ({
        recordedAt: new Date("2026-11-02T00:00:00Z"),
      })),
    },
  },
}));

import { getDryStandard } from "@/lib/iicrc-dry-standards";
import { generatePortalToken } from "@/lib/portal-token";
import { GET } from "../route";

const params = (token: string) => ({ params: Promise.resolve({ token }) });
const req = (token: string) => new NextRequest(`http://localhost/api/portal/${token}`);

beforeEach(() => {
  vi.stubEnv("PORTAL_SECRET", "synthetic-uni-4249-test-only");
  const dry = getDryStandard("plasterboard").dryThreshold;
  const common = {
    sketchRoom: { name: "Kitchen" },
    surfaceType: "plasterboard",
    unit: null,
    invalidatedAt: null,
    isBaseline: false,
  };
  readingsQuery.mockReset();
  readingsQuery.mockResolvedValue([
    { ...common, location: "Spot A", moistureLevel: dry + 5, recordedAt: new Date("2026-11-01T00:00:00Z") },
    { ...common, location: "Spot B", moistureLevel: dry, recordedAt: new Date("2026-11-02T00:00:00Z") },
  ]);
});
afterEach(() => vi.unstubAllEnvs());

describe("UNI-4249: the token API pauses day-by-day drying progress", () => {
  it("retains the authorised job summary and report while never reading or returning the paused status", async () => {
    const token = generatePortalToken("insp_1");
    const res = await GET(req(token), params(token));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.inspectionNumber).toBe("INS-1");
    expect(body.affectedAreas).toEqual([{ id: "area_1", roomZoneId: "Kitchen" }]);
    expect(body.scopeItems).toHaveLength(1);
    expect(body.progressChecks.completedCheckCount).toBe(3);
    expect(body.reportReady).toBe(true);
    expect(body.dryingProgress).toBeNull();
    expect(body.dryingProgressAvailable).toBe(false);
    expect(readingsQuery).not.toHaveBeenCalled();
  });

  it("still refuses an invalid link", async () => {
    const token = "not-an-issued-link";
    const res = await GET(req(token), params(token));
    expect(res.status).toBe(401);
    expect(await res.text()).not.toContain("INS-1");
    expect(readingsQuery).not.toHaveBeenCalled();
  });
});
