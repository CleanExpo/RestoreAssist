/**
 * RA-7610: a free-text-only reading with no SketchRoom still saves.
 * Location stays required; sketchRoomId is optional.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const getServerSession = vi.fn();
const applyRateLimit = vi.fn();
const inspectionFindFirst = vi.fn();
const moistureCreate = vi.fn();
const auditCreate = vi.fn();
const sketchRoomFindFirst = vi.fn();

vi.mock("next-auth", () => ({
  getServerSession: (...args: unknown[]) => getServerSession(...args),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/rate-limiter", () => ({
  applyRateLimit: (...args: unknown[]) => applyRateLimit(...args),
}));
// RA-7755: the capture gate is proven against a real database in
// ../../__tests__/technician-field-capture.integration.test.ts. Here it
// resolves through the existing inspection lookup mock.
vi.mock("@/lib/auth/assert-tenancy", () => ({
  assertInspectionCapturable: async (_s: unknown, id: string) => {
    const row = await inspectionFindFirst({ where: { id }, select: { id: true } });
    return row
      ? { ok: true, data: { id: row.id, userId: "user_1", workspaceId: null } }
      : { ok: false, status: 404, reason: "Inspection not found" };
  },
}));
vi.mock("@/lib/prisma", () => {
  const prisma: Record<string, unknown> = {
    inspection: {
      findFirst: (...a: unknown[]) => inspectionFindFirst(...a),
      // The job lock the create takes inside its transaction.
      updateMany: async () => ({ count: 1 }),
    },
    moistureReading: { create: (...a: unknown[]) => moistureCreate(...a) },
    auditLog: { create: (...a: unknown[]) => auditCreate(...a) },
    sketchRoom: { findFirst: (...a: unknown[]) => sketchRoomFindFirst(...a) },
  };
  // RA-8940: the reading and its audit row are written in one transaction.
  prisma.$transaction = (fn: (tx: unknown) => unknown) => fn(prisma);
  return { prisma };
});
vi.mock("@/lib/workspace/provider-connections", () => ({
  getWorkspaceForUser: async () => null,
}));
vi.mock("@/lib/idempotency", () => ({
  withIdempotency: async (
    request: NextRequest,
    _userId: string,
    handler: (body: string) => Promise<Response>,
  ) => handler(await request.text()),
  getIdempotencyKey: () => ({ ok: true, key: null }),
  completeIdempotentSuccessInTransaction: async () => true,
}));

import { POST } from "../route";

const params = Promise.resolve({ id: "insp_1" });

function postRequest(body: Record<string, unknown>) {
  return new NextRequest("http://localhost/api/inspections/insp_1/moisture", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  getServerSession.mockResolvedValue({ user: { id: "user_1" } });
  applyRateLimit.mockResolvedValue(null);
  inspectionFindFirst.mockResolvedValue({ id: "insp_1", workspaceId: null });
  moistureCreate.mockImplementation(async ({ data }: { data: object }) => ({
    id: "mr_1",
    ...data,
  }));
  auditCreate.mockResolvedValue({ id: "audit_1" });
});

describe("POST /api/inspections/[id]/moisture — RA-7610 free-text fallback", () => {
  it("saves a free-text-only reading with no room", async () => {
    const response = await POST(
      postRequest({
        location: "Subfloor — not on the plan",
        surfaceType: "timber",
        moistureLevel: 19.2,
        depth: "Surface",
      }),
      { params },
    );

    expect(response.status).toBe(201);
    expect(moistureCreate).toHaveBeenCalledTimes(1);
    const written = moistureCreate.mock.calls[0][0].data as {
      location: string;
      sketchRoomId?: string | null;
    };
    expect(written.location).toBe("Subfloor — not on the plan");
    expect(written.sketchRoomId ?? null).toBeNull();
  });

  it("rejects a sketchRoomId from another inspection with 422 and writes nothing", async () => {
    sketchRoomFindFirst.mockResolvedValue(null);

    const response = await POST(
      postRequest({
        location: "Living room",
        surfaceType: "timber",
        moistureLevel: 28,
        depth: "Surface",
        sketchRoomId: "sr-other-job",
      }),
      { params },
    );

    expect(response.status).toBe(422);
    expect(sketchRoomFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "sr-other-job",
          detachedAt: null,
          sketch: { inspectionId: "insp_1" },
        },
      }),
    );
    expect(moistureCreate).not.toHaveBeenCalled();
  });

  it("saves a reading linked to a room on this job", async () => {
    sketchRoomFindFirst.mockResolvedValue({ id: "sr-living" });

    const response = await POST(
      postRequest({
        location: "Living room",
        surfaceType: "timber",
        moistureLevel: 28,
        depth: "Surface",
        sketchRoomId: "sr-living",
      }),
      { params },
    );

    expect(response.status).toBe(201);
    expect(moistureCreate).toHaveBeenCalledTimes(1);
    const written = moistureCreate.mock.calls[0][0].data as {
      sketchRoomId?: string | null;
    };
    expect(written.sketchRoomId).toBe("sr-living");
  });
});
