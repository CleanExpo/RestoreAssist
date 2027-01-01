import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { prisma as scopePrisma } from "@/lib/prisma";

const lookupBuildingOutline = vi.hoisted(() => vi.fn());
const getPropertyDataKey = vi.hoisted(() => vi.fn());

vi.mock("server-only", () => ({}));
vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: vi.fn(async () => null) }));
vi.mock("@/lib/property/outline/lookup", () => ({ lookupBuildingOutline }));
vi.mock("@/lib/property/outline/connections", () => ({ getPropertyDataKey }));
vi.mock("@/lib/auth/assert-tenancy", () => ({
  writeWithinInspectionScope: async (
    _scope: unknown,
    _data: unknown,
    work: (tx: unknown) => unknown,
  ) =>
    (scopePrisma as unknown as { $transaction: (fn: (tx: unknown) => unknown) => unknown })
      .$transaction(work),
  assertInspectionTenancy: vi.fn(),
  assertInspectionReadable: vi.fn(),
  assertInspectionAssignedWrite: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: vi.fn(),
    inspection: { findFirst: vi.fn() },
    inspectionPropertyOutline: { findUnique: vi.fn(), upsert: vi.fn() },
  },
}));

import { getServerSession } from "next-auth";
import {
  assertInspectionAssignedWrite,
  assertInspectionTenancy,
  assertInspectionReadable,
} from "@/lib/auth/assert-tenancy";
import { prisma } from "@/lib/prisma";
import { GET, POST } from "../route";

const session = getServerSession as unknown as ReturnType<typeof vi.fn>;
const assignedWrite = assertInspectionAssignedWrite as unknown as ReturnType<typeof vi.fn>;
const tenancy = assertInspectionReadable as unknown as ReturnType<typeof vi.fn>;
const p = prisma as unknown as {
  $transaction: ReturnType<typeof vi.fn>;
  inspection: { findFirst: ReturnType<typeof vi.fn> };
  inspectionPropertyOutline: {
    findUnique: ReturnType<typeof vi.fn>;
    upsert: ReturnType<typeof vi.fn>;
  };
};

const params = { params: Promise.resolve({ id: "insp-1" }) };
const req = (body?: unknown) =>
  new NextRequest("http://localhost/api/inspections/insp-1/property-outline", {
    method: body === undefined ? "GET" : "POST",
    ...(body !== undefined && {
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  session.mockResolvedValue({ user: { id: "user-a" } });
  assignedWrite.mockResolvedValue({
    ok: true,
    data: {
      inspectionWhere: { id: "insp-1" },
      inspectionManyWhere: { id: "insp-1", workspaceId: "ws-a" },
      childInspectionFilter: undefined,
      viaAssignment: false,
    },
  });
  tenancy.mockResolvedValue({ ok: true, data: { id: "insp-1", userId: "user-a", workspaceId: "ws-a" } });
  p.inspection.findFirst.mockResolvedValue({
    id: "insp-1",
    workspaceId: "ws-a",
    propertyAddress: "1 Test St, Brisbane",
    propertyPostcode: "4000",
    propertyCountry: "AU",
  });
  getPropertyDataKey.mockResolvedValue(null);
  p.$transaction.mockImplementation(async (work: (tx: unknown) => unknown) =>
    work({ inspectionPropertyOutline: p.inspectionPropertyOutline }),
  );
  p.inspectionPropertyOutline.upsert.mockImplementation(async (args: { create: object }) => args.create);
  lookupBuildingOutline.mockResolvedValue({
    ok: true,
    outline: {
      source: "osm",
      sourceFeatureId: "way/1",
      ring: [[153, -27.5], [153.0001, -27.5], [153.0001, -27.4999]],
      attribution: "© OpenStreetMap contributors",
      licence: "ODbL 1.0",
      estimatedFloors: null,
      roofHeightM: null,
      eaveHeightM: null,
      roofShape: null,
    },
    outlineMetres: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }],
    footprintAreaM2: 50,
    query: { latitude: -27.5, longitude: 153, country: "AU" },
    geocodedBy: "nominatim",
    label: "Building outline from OpenStreetMap, 17/12/2026, not surveyed",
  });
});

describe("POST /api/inspections/[id]/property-outline", () => {
  it("refuses a job in another business and never looks anything up", async () => {
    assignedWrite.mockResolvedValueOnce({ ok: false, status: 404, reason: "Inspection not found" });
    const res = await POST(req({}), params);
    expect(res.status).toBe(404);
    expect(lookupBuildingOutline).not.toHaveBeenCalled();
    expect(p.inspection.findFirst).not.toHaveBeenCalled();
    expect(p.inspectionPropertyOutline.upsert).not.toHaveBeenCalled();
  });

  it("reads the job only through the caller's scoped where", async () => {
    await POST(req({}), params);
    expect(p.inspection.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "insp-1", workspaceId: "ws-a" } }),
    );
  });

  it("saves the outline with its source, attribution and 'not surveyed' label", async () => {
    const res = await POST(req({}), params);
    expect(res.status).toBe(201);
    const saved = (await res.json()).data;
    expect(saved.source).toBe("osm");
    expect(saved.attribution).toBe("© OpenStreetMap contributors");
    expect(saved.label).toMatch(/not surveyed$/);
  });

  it("passes no Geoscape or LINZ key when the business has none", async () => {
    await POST(req({}), params);
    expect(lookupBuildingOutline).toHaveBeenCalledWith(
      expect.objectContaining({ geoscapeKey: null, linzKey: null }),
    );
  });

  it("explains the free alternatives when no building is mapped", async () => {
    lookupBuildingOutline.mockResolvedValueOnce({ ok: false, reason: "no_building" });
    const res = await POST(req({}), params);
    expect(res.status).toBe(404);
    expect(JSON.stringify(await res.json())).toMatch(/Scan the rooms/);
  });
});

describe("GET /api/inspections/[id]/property-outline", () => {
  it("refuses a job the caller can't reach", async () => {
    tenancy.mockResolvedValueOnce({ ok: false, status: 403, reason: "Forbidden" });
    const res = await GET(req(), params);
    expect(res.status).toBe(403);
    expect(p.inspectionPropertyOutline.findUnique).not.toHaveBeenCalled();
  });
});
