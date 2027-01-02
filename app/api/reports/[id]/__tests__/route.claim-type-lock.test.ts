/**
 * RA-8899 PR2 (Phill's ruling, 05/12/2026): a saved job's claim type is fixed.
 * PUT /api/reports/[id] and PATCH /api/reports/[id]/sections refuse a request
 * that would change it, and never write hazardType. Synthetic data only.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth/own-records", () =>
  import("@/lib/auth/__tests__/helpers/own-records-current-member"),
);
vi.mock("@/lib/auth/redact-money");
import { NextRequest } from "next/server";

const getServerSession = vi.fn();
const reportFindFirst = vi.fn();
const reportUpdate = vi.fn();

vi.mock("next-auth", () => ({
  getServerSession: (...a: unknown[]) => getServerSession(...a),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    report: {
      findFirst: (...a: unknown[]) => reportFindFirst(...a),
      findUnique: (...a: unknown[]) => reportFindFirst(...a),
      update: (...a: unknown[]) => reportUpdate(...a),
    },
  },
}));
vi.mock("@/lib/reports/report-equipment-response", () => ({
  withCurrentEquipment: async (r: unknown) => r,
  currentReportEquipment: async () => ({}),
}));

import { PUT } from "../route";
import { PATCH } from "../sections/route";
import { prisma as database } from "@/lib/prisma";

// A save is one transaction: here, on the same stand-in.
Object.assign(database, {
  $transaction: (run: (tx: unknown) => unknown) => run(database),
  $queryRaw: async () => [],
});

const params = { params: Promise.resolve({ id: "r1" }) };

beforeEach(() => {
  vi.clearAllMocks();
  getServerSession.mockResolvedValue({ user: { id: "u1" } });
  reportFindFirst.mockResolvedValue({
    id: "r1",
    userId: "u1",
    hazardType: "Biohazard",
    status: "DRAFT",
    clientId: null,
    clientName: "Synthetic",
  });
  reportUpdate.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    id: "r1",
    hazardType: "Biohazard",
    ...data,
  }));
});

function put(body: Record<string, unknown>) {
  return PUT(
    new NextRequest("http://localhost/api/reports/r1", {
      method: "PUT",
      body: JSON.stringify(body),
    }),
    params,
  );
}

function patch(data: Record<string, unknown>) {
  return PATCH(
    new NextRequest("http://localhost/api/reports/r1/sections", {
      method: "PATCH",
      body: JSON.stringify({ section: "claim details", data }),
    }),
    params,
  );
}

describe("PUT /api/reports/[id] keeps the saved claim type", () => {
  it("refuses to change a Biohazard job to Water, and saves nothing", async () => {
    const res = await put({ title: "Synthetic", hazardType: "Water" });
    expect(res.status).toBe(409);
    expect(JSON.stringify(await res.json())).toContain("claim type is fixed");
    expect(reportUpdate).not.toHaveBeenCalled();
  });

  it("saves other fields and never writes hazardType (positive control)", async () => {
    const res = await put({ title: "Synthetic", hazardType: "Biohazard" });
    expect(res.status).toBe(200);
    expect(reportUpdate).toHaveBeenCalledOnce();
    const { data } = reportUpdate.mock.calls[0][0] as { data: Record<string, unknown> };
    expect(data.title).toBe("Synthetic");
    expect(data.hazardType).toBeUndefined();
  });
});

describe("PATCH /api/reports/[id]/sections keeps the saved claim type", () => {
  it("refuses to change a Biohazard job to Water, and saves nothing", async () => {
    const res = await patch({ clientName: "Synthetic Client", hazardType: "Water" });
    expect(res.status).toBe(409);
    expect(reportUpdate).not.toHaveBeenCalled();
  });

  it("saves the section and never writes hazardType (positive control)", async () => {
    const res = await patch({ clientName: "Synthetic Client", hazardType: "Biohazard" });
    expect(res.status).toBe(200);
    const { data } = reportUpdate.mock.calls[0][0] as { data: Record<string, unknown> };
    expect(data.clientName).toBe("Synthetic Client");
    expect(data).not.toHaveProperty("hazardType");
  });
});
