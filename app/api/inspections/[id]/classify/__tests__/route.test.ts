import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const getServerSession = vi.fn();
const applyRateLimit = vi.fn();
const userFindUnique = vi.fn();
const inspectionFindUnique = vi.fn();
const assertInspectionTenancy = vi.fn();
const resolveWorkspaceAiKey = vi.fn();
const classifyInspection = vi.fn();

vi.mock("next-auth", () => ({
  getServerSession: (...args: unknown[]) => getServerSession(...args),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/rate-limiter", () => ({
  applyRateLimit: (...args: unknown[]) => applyRateLimit(...args),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: {
      findUnique: (...args: unknown[]) => userFindUnique(...args),
    },
    inspection: {
      findUnique: (...args: unknown[]) => inspectionFindUnique(...args),
    },
  },
}));
vi.mock("@/lib/auth/assert-tenancy", () => ({
  assertInspectionTenancy: (...args: unknown[]) =>
    assertInspectionTenancy(...args),
}));
vi.mock("@/lib/ai/resolve-workspace-ai-key", () => ({
  resolveWorkspaceAiKey: (...args: unknown[]) => resolveWorkspaceAiKey(...args),
  NoWorkspaceKeyError: class NoWorkspaceKeyError extends Error {},
}));
vi.mock("@/lib/services/ai/classify-inspection", () => ({
  classifyInspection: (...args: unknown[]) => classifyInspection(...args),
}));

import { POST } from "../route";

beforeEach(() => {
  getServerSession.mockReset();
  applyRateLimit.mockReset();
  userFindUnique.mockReset();
  inspectionFindUnique.mockReset();
  assertInspectionTenancy.mockReset();
  resolveWorkspaceAiKey.mockReset();
  classifyInspection.mockReset();

  getServerSession.mockResolvedValue({ user: { id: "user_1" } });
  applyRateLimit.mockResolvedValue(null);
  userFindUnique.mockResolvedValue({
    id: "user_1",
    subscriptionStatus: "ACTIVE",
  });
  assertInspectionTenancy.mockResolvedValue({ ok: true });
  resolveWorkspaceAiKey.mockResolvedValue({
    workspaceId: "ws_1",
    apiKey: "sk-ant-test",
  });
  inspectionFindUnique.mockResolvedValue({
    id: "inspection_1",
    inspectionNumber: "INS-001",
    propertyAddress: "1 Test St",
    propertyPostcode: "4000",
    moistureReadings: [
      {
        location: "Kitchen",
        surfaceType: "Gyprock",
        moistureLevel: 24,
        depth: null,
        unit: "%MC",
        notes: null,
      },
    ],
    affectedAreas: [],
  });
});

function postRequest() {
  return new NextRequest(
    "http://localhost/api/inspections/inspection_1/classify",
    { method: "POST" },
  );
}

describe("POST /api/inspections/[id]/classify", () => {
  it("returns 402 with the NoWorkspaceKeyError shape when the workspace has no key", async () => {
    const { NoWorkspaceKeyError } = await import(
      "@/lib/ai/resolve-workspace-ai-key"
    );
    resolveWorkspaceAiKey.mockRejectedValueOnce(
      new NoWorkspaceKeyError("ANTHROPIC"),
    );

    const response = await POST(postRequest(), {
      params: Promise.resolve({ id: "inspection_1" }),
    });
    const body = await response.json();

    expect(response.status).toBe(402);
    expect(body.error.code).toBe("PAYMENT_REQUIRED");
    // The customer workload must never reach the provider on no key.
    expect(classifyInspection).not.toHaveBeenCalled();
  });

  it("does not expose provider failure details", async () => {
    classifyInspection.mockResolvedValueOnce({
      ok: false,
      reason: "API_ERROR",
      detail: "provider failed with key sk-secret and stack trace",
    });

    const response = await POST(postRequest(), {
      params: Promise.resolve({ id: "inspection_1" }),
    });
    const body = await response.json();

    expect(response.status).toBe(500);
    expect(body).toEqual({ error: "API_ERROR" });
    // Reference and withdrawn readings are never sent as damage (RA-8804).
    expect(inspectionFindUnique.mock.calls[0][0].select.moistureReadings.where).toEqual({
      isBaseline: false,
      invalidatedAt: null,
      OR: [{ unit: null }, { unit: { notIn: ["RH", "CELSIUS"] } }],
    });
  });

  describe("humidity and temperature say nothing about the material (RA-8804)", () => {
    const row = (unit: string | null, moistureLevel: number) => ({
      location: "Kitchen", surfaceType: "Gyprock", moistureLevel, depth: null, unit, notes: null,
    });
    const classify = async (moistureReadings: unknown[]) => {
      inspectionFindUnique.mockResolvedValue({
        id: "inspection_1", inspectionNumber: "INS-001", propertyPostcode: "4000",
        moistureReadings, affectedAreas: [],
      });
      classifyInspection.mockResolvedValue({
        ok: true,
        data: { waterCategory: "CATEGORY_1", waterClass: "CLASS_1", confidence: 80, reasoning: "x" },
      });
      return POST(postRequest(), { params: Promise.resolve({ id: "inspection_1" }) });
    };

    it("refuses a job that has nothing else", async () => {
      const response = await classify([row("RH", 80), row("CELSIUS", 22)]);
      expect(response.status).toBe(400);
      expect(classifyInspection).not.toHaveBeenCalled();
    });

    it("sends and counts only the moisture readings", async () => {
      const response = await classify([row("RH", 80), row("WME", 24), row(null, 18)]);
      const sent = classifyInspection.mock.calls[0][0].payload.moistureReadings;
      expect(sent.map((r: { moistureLevel: number }) => r.moistureLevel)).toEqual([24, 18]);
      expect((await response.json()).inputSummary.moistureReadings).toBe(2);
    });
  });
});
