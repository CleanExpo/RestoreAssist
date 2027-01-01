/**
 * RA-7586 — the offline-sync ledger (`ClientMutation`) for the inspection
 * capture routes.
 *
 * The mobile and offline capture clients send `Idempotency-Key` plus
 * `x-restoreassist-mutation-id`, and `withIdempotency` records a ledger row
 * for them. The routes used to hand it the inspection's `workspaceId`, which
 * no create path writes, so no row was ever recorded. These tests run the
 * real `withIdempotency` against production-shaped data (`workspaceId: null`)
 * and assert on the ledger rows it writes.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { prisma as scopePrisma } from "@/lib/prisma";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => {
  const idempotencyRecords = new Map<string, any>();
  return {
    getServerSession: vi.fn(),
    getWorkspaceForUser: vi.fn(),
    inspectionFindFirst: vi.fn(),
    moistureCreate: vi.fn(),
    environmentalCreate: vi.fn(),
    affectedAreaCreate: vi.fn(),
    auditCreate: vi.fn(),
    clientMutationCreate: vi.fn(),
    clientMutationUpdateMany: vi.fn(),
    idempotencyRecords,
    idempotencyRecord: {
      async create({ data }: { data: any }) {
        if (idempotencyRecords.has(data.cacheKey)) throw { code: "P2002" };
        const record = {
          ...data,
          responseStatus: data.responseStatus ?? null,
          responseBody: data.responseBody ?? null,
          responseContentType: data.responseContentType ?? null,
        };
        idempotencyRecords.set(data.cacheKey, record);
        return record;
      },
      async findUnique({ where }: { where: { cacheKey: string } }) {
        return idempotencyRecords.get(where.cacheKey) ?? null;
      },
      async update({ where, data }: { where: { cacheKey: string }; data: any }) {
        const updated = { ...idempotencyRecords.get(where.cacheKey), ...data };
        idempotencyRecords.set(where.cacheKey, updated);
        return updated;
      },
      // Completion updates only its own PENDING reservation for the same fingerprint.
      async updateMany({ where, data }: { where: { cacheKey: string; id?: string; status?: string; fingerprint?: string }; data: any }) {
        const record = idempotencyRecords.get(where.cacheKey);
        if (!record || (where.id && record.id !== where.id) ||
            (where.status && record.status !== where.status) ||
            (where.fingerprint && record.fingerprint !== where.fingerprint)) return { count: 0 };
        idempotencyRecords.set(where.cacheKey, { ...record, ...data });
        return { count: 1 };
      },
      async deleteMany() {
        return { count: 0 };
      },
    },
  };
});

vi.mock("next-auth", () => ({
  getServerSession: (...a: unknown[]) => mocks.getServerSession(...a),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/rate-limiter", () => ({
  applyRateLimit: async () => null,
}));
vi.mock("@/lib/workspace/provider-connections", () => ({
  getWorkspaceForUser: (...a: unknown[]) => mocks.getWorkspaceForUser(...a),
}));
// RA-7755: the capture gate is proven against a real database in
// ./technician-field-capture.integration.test.ts. Here it
// resolves through the existing inspection lookup mock.
vi.mock("@/lib/auth/assert-tenancy", () => ({
  // D-028: scoped writes run their work against the mocked client here;
  // the claim itself is proven against Postgres in the integration table.
  writeWithinInspectionScope: async (
    _scope: unknown,
    _data: unknown,
    work: (tx: unknown) => unknown,
  ) => work(scopePrisma),
  assertInspectionCapturable: async (_s: unknown, id: string) => {
    const row = await mocks.inspectionFindFirst({ where: { id }, select: { id: true } });
    return row
      ? { ok: true, data: { id: row.id, userId: "user_1", workspaceId: null } }
      : { ok: false, status: 404, reason: "Inspection not found" };
  },
  // D-028: environmental and affected-areas gate on the assigned-write helper,
  // resolved here through the same lookup mock.
  assertInspectionAssignedWrite: async (_s: unknown, id: string) => {
    const row = await mocks.inspectionFindFirst({ where: { id }, select: { id: true } });
    return row
      ? {
          ok: true,
          data: {
            inspectionWhere: { id },
            inspectionManyWhere: { id },
            childInspectionFilter: undefined,
            viaAssignment: false,
          },
        }
      : { ok: false, status: 404, reason: "Inspection not found" };
  },
}));
vi.mock("@/lib/prisma", () => {
  const prisma: Record<string, unknown> = {
    inspection: {
      findFirst: (...a: unknown[]) => mocks.inspectionFindFirst(...a),
      // The moisture route claims the job row before it writes the reading.
      updateMany: async () => ({ count: 1 }),
    },
    moistureReading: {
      create: (...a: unknown[]) => mocks.moistureCreate(...a),
    },
    environmentalData: {
      create: (...a: unknown[]) => mocks.environmentalCreate(...a),
    },
    affectedArea: {
      create: (...a: unknown[]) => mocks.affectedAreaCreate(...a),
    },
    auditLog: { create: (...a: unknown[]) => mocks.auditCreate(...a) },
    idempotencyRecord: mocks.idempotencyRecord,
    clientMutation: {
      create: (...a: unknown[]) => mocks.clientMutationCreate(...a),
      updateMany: (...a: unknown[]) => mocks.clientMutationUpdateMany(...a),
    },
  };
  // RA-8940: the moisture reading, its audit row and the cached reply commit
  // in one transaction.
  prisma.$transaction = (fn: (tx: unknown) => unknown) => fn(prisma);
  return { prisma };
});

import { POST as postMoisture } from "../moisture/route";
import { POST as postEnvironmental } from "../environmental/route";
import { POST as postAffectedArea } from "../affected-areas/route";

type Handler = (
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
) => Promise<Response>;

const ROUTES: Array<{
  name: string;
  segment: string;
  post: Handler;
  body: Record<string, unknown>;
  mutationType: string;
  okStatus: number;
}> = [
  {
    name: "moisture",
    segment: "moisture",
    post: postMoisture as Handler,
    body: { location: "Living room", surfaceType: "timber", moistureLevel: 18.5 },
    mutationType: "moisture-reading",
    okStatus: 201,
  },
  {
    name: "environmental",
    segment: "environmental",
    post: postEnvironmental as Handler,
    body: { ambientTemperature: 22, humidityLevel: 55 },
    mutationType: "environmental-data",
    okStatus: 200,
  },
  {
    name: "affected-areas",
    segment: "affected-areas",
    post: postAffectedArea as Handler,
    body: { roomZoneId: "rz_1", affectedAreaSqm: 12, waterSource: "Category 1" },
    mutationType: "affected-area",
    okStatus: 201,
  },
];

function syncRequest(segment: string, body: Record<string, unknown>, n: string) {
  return new NextRequest(`http://localhost/api/inspections/insp_1/${segment}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "idempotency-key": `idem-${segment}-${n}`,
      "x-restoreassist-mutation-id": `ra-${segment}-${n}`,
    },
    body: JSON.stringify(body),
  });
}

const params = () => ({ params: Promise.resolve({ id: "insp_1" }) });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.idempotencyRecords.clear();
  mocks.getServerSession.mockResolvedValue({ user: { id: "user_1" } });
  mocks.getWorkspaceForUser.mockResolvedValue({ id: "ws_user", name: "Crew" });
  // Production reality: no create path writes Inspection.workspaceId.
  mocks.inspectionFindFirst.mockResolvedValue({ id: "insp_1", workspaceId: null });
  for (const create of [
    mocks.moistureCreate,
    mocks.environmentalCreate,
    mocks.affectedAreaCreate,
  ]) {
    create.mockImplementation(async ({ data }: { data: any }) => ({
      id: "row_1",
      ...data,
    }));
  }
  mocks.auditCreate.mockResolvedValue({ id: "audit_1" });
  mocks.clientMutationCreate.mockResolvedValue({ id: "cm_1" });
  mocks.clientMutationUpdateMany.mockResolvedValue({ count: 1 });
});

describe.each(ROUTES)(
  "POST /api/inspections/[id]/$name — client-mutation ledger (RA-7586)",
  ({ segment, post, body, mutationType, okStatus }) => {
    it("records the ledger row under the signed-in user's workspace when the inspection has none", async () => {
      const res = await post(syncRequest(segment, body, "1"), params());

      expect(res.status).toBe(okStatus);
      expect(mocks.getWorkspaceForUser).toHaveBeenCalledWith("user_1");
      expect(mocks.clientMutationCreate).toHaveBeenCalledTimes(1);
      expect(mocks.clientMutationCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({
          workspaceId: "ws_user",
          userId: "user_1",
          inspectionId: "insp_1",
          mutationId: `ra-${segment}-1`,
          mutationType,
          method: "POST",
          path: `/api/inspections/insp_1/${segment}`,
          status: "PENDING",
        }),
      });
      expect(mocks.clientMutationUpdateMany).toHaveBeenCalledWith({
        where: { workspaceId: "ws_user", mutationId: `ra-${segment}-1` },
        data: expect.objectContaining({
          status: "COMPLETE",
          responseStatus: okStatus,
        }),
      });
    });

    it("still saves, with no ledger row, when the user has no workspace", async () => {
      mocks.getWorkspaceForUser.mockResolvedValue(null);

      const res = await post(syncRequest(segment, body, "2"), params());

      expect(res.status).toBe(okStatus);
      expect(mocks.clientMutationCreate).not.toHaveBeenCalled();
      expect(mocks.clientMutationUpdateMany).not.toHaveBeenCalled();
    });

    it("still refuses an inspection the caller does not own", async () => {
      mocks.inspectionFindFirst.mockResolvedValue(null);

      const res = await post(syncRequest(segment, body, "3"), params());

      expect(res.status).toBe(404);
      expect(mocks.inspectionFindFirst).toHaveBeenCalledWith(
        // Every route now goes through a gate that looks the inspection up by
        // id: moisture the capture gate (RA-7755), environmental and
        // affected-areas the assigned-write gate (D-028). Both are proven
        // against a real database in technician-field-capture.integration.test.ts.
        expect.objectContaining({ where: { id: "insp_1" } }),
      );
      expect(mocks.clientMutationCreate).not.toHaveBeenCalled();
    });
  },
);

it("room conditions that waited for signal keep the time they were taken", async () => {
  const hour = 60 * 60 * 1000;
  const request = syncRequest("environmental", { ambientTemperature: 22, humidityLevel: 55 }, "held");
  request.headers.set("x-restoreassist-taken-at", String(Date.now() - hour));
  expect((await postEnvironmental(request, params())).status).toBe(200);
  const { recordedAt } = mocks.environmentalCreate.mock.calls[0][0].data;
  expect(Math.abs(Date.now() - hour - recordedAt.getTime())).toBeLessThan(5_000);
});
