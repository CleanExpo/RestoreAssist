import { beforeEach, describe, expect, it, vi } from "vitest";
import { prisma as scopePrisma } from "@/lib/prisma";
import { NextRequest } from "next/server";

const mockGetServerSession = vi.fn();
const mockFindFirst = vi.fn();
const mockTransaction = vi.fn();

vi.mock("next-auth", () => ({
  getServerSession: (...a: unknown[]) => mockGetServerSession(...a),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
// D-028: the handler gates on the assigned-write helper; here it admits
// whoever the inspection lookup mock returns a row for.
vi.mock("@/lib/auth/assert-tenancy", () => ({
  // RA-8734: the GET reads with the organisation read reach; the inspection
  // lookup mock below decides whether a row exists.
  resolveInspectionReach: async () => ({ ok: true, data: {} }),
  // D-028: scoped writes run their work against the mocked client here;
  // the claim itself is proven against Postgres in the integration table.
  writeWithinInspectionScope: async (
    _scope: unknown,
    _data: unknown,
    work: (tx: unknown) => unknown,
  ) =>
    // Run through the mocked $transaction so the test's tx object is used.
    (
      scopePrisma as unknown as {
        $transaction: (fn: (tx: unknown) => unknown) => unknown;
      }
    ).$transaction(work),
  assertInspectionAssignedWrite: async (_s: unknown, id: string) =>
    (await mockFindFirst({ where: { id } }))
      ? {
          ok: true,
          data: {
            inspectionWhere: { id },
            inspectionManyWhere: { id },
            childInspectionFilter: undefined,
            viaAssignment: false,
          },
        }
      : { ok: false, status: 404, reason: "Inspection not found" },
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    inspection: { findFirst: (...a: unknown[]) => mockFindFirst(...a) },
    $transaction: (...a: unknown[]) => mockTransaction(...a),
  },
}));

import { GET, POST } from "../route";

function req(method: string, body?: unknown) {
  return new NextRequest("http://localhost:3001/api/inspections/i1/classification", {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
}

describe("classification route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetServerSession.mockResolvedValue({ user: { id: "u1" } });
  });

  it("GET returns null classification when none exist", async () => {
    mockFindFirst.mockResolvedValue({
      id: "i1",
      status: "DRAFT",
      inspectionNumber: "NIR-1",
      classifications: [],
      affectedAreas: [],
      waterDamageClassification: null,
    });
    const res = await GET(req("GET"), {
      params: Promise.resolve({ id: "i1" }),
    });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.classification).toBeNull();
  });

  it("POST persists category/class and upserts water damage gates", async () => {
    mockFindFirst.mockResolvedValue({
      id: "i1",
      claimType: null,
      photos: [{ id: "p1" }, { id: "p2" }, { id: "p3" }],
    });

    const created = {
      id: "c1",
      category: "2",
      class: "3",
      justification: "Grey water from dishwasher",
      standardReference: "IICRC S500:2021 §7.1 (technician recorded)",
      confidence: 100,
      isFinal: true,
    };

    mockTransaction.mockImplementation(async (fn: (tx: unknown) => unknown) => {
      const tx = {
        classification: {
          findFirst: vi.fn().mockResolvedValue(null),
          create: vi.fn().mockResolvedValue(created),
        },
        waterDamageClassification: {
          upsert: vi.fn().mockResolvedValue({}),
        },
        inspection: {
          update: vi.fn().mockResolvedValue({}),
        },
        auditLog: {
          create: vi.fn().mockResolvedValue({}),
        },
      };
      return fn(tx);
    });

    const res = await POST(
      req("POST", {
        category: "2",
        class: "3",
        justification: "Grey water from dishwasher",
      }),
      { params: Promise.resolve({ id: "i1" }) },
    );
    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json.classification.category).toBe("2");
    expect(json.classification.class).toBe("3");
  });
});
