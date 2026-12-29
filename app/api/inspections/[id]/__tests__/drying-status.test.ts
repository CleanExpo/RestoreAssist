import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));

const mockAssertTenancy = vi.fn();
vi.mock("@/lib/auth/assert-tenancy", () => ({
  assertInspectionReadable: (...a: unknown[]) => mockAssertTenancy(...a),
}));

const mockMoistureFindMany = vi.fn();
vi.mock("@/lib/prisma", () => ({
  prisma: {
    dryingGoalRecord: { findUnique: async () => null },
    moistureReading: {
      findMany: (...a: unknown[]) => mockMoistureFindMany(...a),
    },
  },
}));

import { getServerSession } from "next-auth";
const mockSession = vi.mocked(getServerSession);

function req() {
  return new NextRequest("http://localhost/api/inspections/i1/drying-status");
}
const ctx = { params: Promise.resolve({ id: "i1" }) };

describe("GET /api/inspections/[id]/drying-status", () => {
  beforeEach(() => vi.clearAllMocks());

  it("401 when unauthenticated", async () => {
    mockSession.mockResolvedValue(null);
    const { GET } = await import("../drying-status/route");
    const res = await GET(req(), ctx);
    expect(res.status).toBe(401);
  });

  it("propagates a tenancy failure (403/404)", async () => {
    mockSession.mockResolvedValue({ user: { id: "u1" } } as any);
    mockAssertTenancy.mockResolvedValue({ ok: false, status: 403, reason: "Forbidden" });
    const { GET } = await import("../drying-status/route");
    const res = await GET(req(), ctx);
    expect(res.status).toBe(403);
  });

  it("returns a not-ready readiness when materials are still wet", async () => {
    mockSession.mockResolvedValue({ user: { id: "u1" } } as any);
    mockAssertTenancy.mockResolvedValue({ ok: true });
    mockMoistureFindMany.mockResolvedValue([
      { id: "ref", location: "Ref", surfaceType: "drywall", moistureLevel: 0.4, unit: "PERCENT_MC", isBaseline: true },
      { id: "bath", isMonitoringPoint: true, location: "Bathroom", surfaceType: "drywall", moistureLevel: 22, unit: "PERCENT_MC", isBaseline: false },
    ]);
    const { GET } = await import("../drying-status/route");
    const res = await GET(req(), ctx);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.ready).toBe(false);
    expect(body.data.wetCount).toBe(1);
    expect(body.data.hasBaseline).toBe(true);
    expect(body.data.wet[0].location).toBe("Bathroom");
  });

  it("returns ready when baseline exists and all readings are dry", async () => {
    mockSession.mockResolvedValue({ user: { id: "u1" } } as any);
    mockAssertTenancy.mockResolvedValue({ ok: true });
    mockMoistureFindMany.mockResolvedValue([
      { id: "ref", location: "Ref", surfaceType: "drywall", moistureLevel: 0.4, unit: "PERCENT_MC", isBaseline: true },
      { id: "bath", isMonitoringPoint: true, location: "Bathroom", surfaceType: "drywall", moistureLevel: 0.3, unit: "PERCENT_MC", isBaseline: false },
    ]);
    const { GET } = await import("../drying-status/route");
    const res = await GET(req(), ctx);
    const body = await res.json();
    expect(body.data.ready).toBe(true);
    expect(body.data.blockers).toEqual([]);
  });

  describe("what can't be told yet (RA-8804)", () => {
    const row = (over: Record<string, unknown>) => ({
      id: "p", location: "Hall", surfaceType: "drywall", moistureLevel: 0.3,
      unit: "PERCENT_MC", isBaseline: false, isMonitoringPoint: true, ...over,
    });
    const reference = row({ id: "ref", location: "Ref", isBaseline: true, moistureLevel: 0.4 });
    const status = async (rows: unknown[]) => {
      mockSession.mockResolvedValue({ user: { id: "u1" } } as any);
      mockAssertTenancy.mockResolvedValue({ ok: true });
      mockMoistureFindMany.mockResolvedValue(rows);
      const { GET } = await import("../drying-status/route");
      return (await (await GET(req(), ctx)).json()).data;
    };

    it("a job with no readings is not ready", async () => {
      const data = await status([]);
      expect(data).toMatchObject({ ready: false, totalAssessed: 0, wetCount: 0, hasBaseline: false });
      expect(data.blockers).toContain("No moisture readings recorded yet.");
    });

    it("counts every point once, and not the reference", async () => {
      const data = await status([reference, row({}), row({ id: "b", location: "Den" }), row({ id: "c", location: "Bath", moistureLevel: 9 })]);
      expect(data).toMatchObject({ ready: false, totalAssessed: 3, wetCount: 1 });
    });

    it("dry readings without a reference reading are not ready", async () => {
      const data = await status([row({})]);
      expect(data).toMatchObject({ ready: false, hasBaseline: false, wetCount: 0, totalAssessed: 1 });
      expect(data.blockers.join(" ")).toMatch(/reference reading/);
    });

    it.each([2, 99])("a material with no guide value reading %i is neither wet nor dry", async (moistureLevel) => {
      const data = await status([reference, row({}), row({ id: "tile", surfaceType: "Ceramic tile", moistureLevel })]);
      expect(data).toMatchObject({ ready: false, totalAssessed: 1, notComparedCount: 1, wetCount: 0 });
      expect(data.blockers.length).toBeGreaterThan(0);
    });

    it("humidity and temperature are not counted as readings of the material", async () => {
      const data = await status([
        reference,
        row({}),
        row({ id: "rh", unit: "RH", moistureLevel: 60 }),
        row({ id: "c", unit: "CELSIUS", moistureLevel: 60 }),
      ]);
      expect(data).toMatchObject({ ready: true, totalAssessed: 1, wetCount: 0 });
    });
  });
});

it("a wet spot is still counted when 200 newer readings are dry (RA-9362)", async () => {
  mockSession.mockResolvedValue({ user: { id: "u1" } } as any);
  mockAssertTenancy.mockResolvedValue({ ok: true });
  const row = (location: string, moistureLevel: number, isBaseline = false) => ({
    location, surfaceType: "timber", moistureLevel, unit: "PERCENT_MC", isBaseline,
  });
  const newestFirst = [
    row("Ref", 10, true),
    ...Array.from({ length: 200 }, (_, i) => row(`Spot ${i}`, 9)),
    row("Bathroom", 40),
  ];
  mockMoistureFindMany.mockImplementation(async (args: { take?: number }) => newestFirst.slice(0, args.take));
  const { GET } = await import("../drying-status/route");
  const { data } = await (await GET(req(), ctx)).json();
  expect(data).toMatchObject({ ready: false, wetCount: 1 });
});
