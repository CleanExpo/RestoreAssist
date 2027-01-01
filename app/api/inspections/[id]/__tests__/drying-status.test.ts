import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));

const mockAssertTenancy = vi.fn();
vi.mock("@/lib/auth/assert-tenancy", () => ({
  assertInspectionReadable: (...a: unknown[]) => mockAssertTenancy(...a),
}));

const mockMoistureFindMany = vi.fn();
const mockPointFindMany = vi.fn(async (..._a: unknown[]): Promise<unknown[]> => []);
const mockVisitFindFirst = vi.fn(async (..._a: unknown[]): Promise<unknown> => null);
vi.mock("@/lib/prisma", () => ({
  prisma: {
    moistureReading: {
      findMany: (...a: unknown[]) => mockMoistureFindMany(...a),
    },
    moisturePoint: { findMany: (...a: unknown[]) => mockPointFindMany(...a) },
    siteVisit: { findFirst: (...a: unknown[]) => mockVisitFindFirst(...a) },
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
      { location: "Ref", surfaceType: "drywall", moistureLevel: 0.4, unit: "PERCENT_MC", isBaseline: true },
      { location: "Bathroom", surfaceType: "drywall", moistureLevel: 22, unit: "PERCENT_MC", isBaseline: false },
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
      { location: "Ref", surfaceType: "drywall", moistureLevel: 0.4, unit: "PERCENT_MC", isBaseline: true },
      { location: "Bathroom", surfaceType: "drywall", moistureLevel: 0.8, unit: "PERCENT_MC", isBaseline: false },
    ]);
    const { GET } = await import("../drying-status/route");
    const res = await GET(req(), ctx);
    const body = await res.json();
    expect(body.data.ready).toBe(true);
    expect(body.data.blockers).toEqual([]);
  });

  describe("monitoring points", () => {
    const base = { location: "Ref", surfaceType: "drywall", moistureLevel: 0.4, unit: "PERCENT_MC", isBaseline: true };
    const dry = { ...base, location: "Hall", moistureLevel: 0.8, isBaseline: false };
    const status = async () => {
      mockSession.mockResolvedValue({ user: { id: "u1" } } as any);
      mockAssertTenancy.mockResolvedValue({ ok: true });
      mockMoistureFindMany.mockResolvedValue([base]);
      const { GET } = await import("../drying-status/route");
      return (await (await GET(req(), ctx)).json()).data;
    };

    it("judges a point by its newest valid reading and leaves out removed material", async () => {
      mockPointFindMany.mockResolvedValueOnce([{ readings: [dry] }]);
      expect(await status()).toMatchObject({ ready: true, totalAssessed: 2 });
      expect(mockMoistureFindMany.mock.calls[0][0].where.pointId).toBeNull();
      expect(mockPointFindMany.mock.calls[0][0]).toMatchObject({
        where: { inspectionId: "i1", status: { in: ["ACTIVE", "STOPPED"] } },
        select: { readings: { where: { invalidatedAt: null }, orderBy: [{ recordedAt: "desc" }, { id: "desc" }], take: 1 } },
      });
    });

    it("is not ready while a point has no reading", async () => {
      mockPointFindMany.mockResolvedValueOnce([{ readings: [dry] }, { readings: [] }]);
      expect(await status()).toMatchObject({ ready: false, blockers: ["1 monitoring point has no valid reading"] });
    });

    it("is not ready while a visit is open", async () => {
      mockVisitFindFirst.mockResolvedValueOnce({ visitNumber: 2 });
      expect(await status()).toMatchObject({ ready: false, blockers: ["visit 2 has not been submitted"] });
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
