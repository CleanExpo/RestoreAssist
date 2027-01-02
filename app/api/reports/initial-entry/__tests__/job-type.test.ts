/**
 * RA-8899 PR2 (spec §28.2, §28.5 criterion 6): the New Report save takes its
 * claim profile from the wizard's job type, decided once when the body is read.
 *
 * Only infrastructure is replaced (session, Prisma rows, rate limiter,
 * idempotency reservation, credits, analytics, tenancy).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  session: vi.fn(), user: vi.fn(), clientFind: vi.fn(), clientCreate: vi.fn(),
  clientUpdate: vi.fn(), create: vi.fn(), deduct: vi.fn(), refund: vi.fn(), firstSaved: vi.fn(),
  transaction: vi.fn(), inspectionFind: vi.fn(), inspectionUpdate: vi.fn(), inspectionWrite: vi.fn(),
  idemComplete: vi.fn(), idemFind: vi.fn(), reportFind: vi.fn(),
}));
vi.mock("@/lib/auth/own-records", () =>
  import("@/lib/auth/__tests__/helpers/own-records-current-member"),
);
vi.mock("next-auth", () => ({ getServerSession: mocks.session }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/prisma", () => ({ prisma: {
  $transaction: mocks.transaction,
  user: { findUnique: mocks.user },
  $executeRaw: async () => 0,
    $queryRaw: async (...args: unknown[]) => [await mocks.clientFind(...args)].filter(Boolean),
    client: { createManyAndReturn: async (a: { data: unknown[] }) => [await mocks.clientCreate({ ...a, data: a.data[0] })], update: mocks.clientUpdate },
  report: { create: mocks.create, findFirst: mocks.reportFind },
  inspection: { findFirst: mocks.inspectionFind, updateMany: mocks.inspectionUpdate },
  idempotencyRecord: { updateMany: mocks.idemComplete, findUnique: mocks.idemFind },
} }));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: async () => null }));
vi.mock("@/lib/idempotency", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/idempotency")>(),
  withIdempotency: async (
    request: { text: () => Promise<string> }, _id: string, callback: (body: string) => unknown,
  ) => callback(await request.text()),
}));
vi.mock("@/lib/report-limits", () => ({
  canCreateReport: async () => ({ allowed: true }), deductCreditsAndTrackUsage: mocks.deduct,
  refundCreditsAndTrackUsage: mocks.refund,
}));
vi.mock("@/lib/analytics/first-report-saved", () => ({ recordFirstReportSaved: mocks.firstSaved }));
vi.mock("@/lib/auth/assert-tenancy", () => ({ resolveReportFinancialReach: vi.fn(), resolveInspectionWrite: mocks.inspectionWrite, resolveClientMatchScope: async () => ({ workspaceId: null }) }));
vi.mock("@/lib/services/ai/generate-enhanced-report", () => ({
  enhancedReportJurisdiction: vi.fn(), resolveEnhancedReportStateInfo: vi.fn(),
}));

import { GET, POST } from "../route";

const base = {
  clientName: "Synthetic Client", clientContactDetails: "synthetic@example.test",
  propertyAddress: "1 Test Street", propertyPostcode: "4000",
};
// Water-only data as the wizard sends it. The selection names a real group;
// with no rate card mocked it can only be priced if the pricing block runs.
const nirData = {
  moistureReadings: [{ location: "Lounge wall", surfaceType: "Drywall", moistureLevel: 32, depth: "Surface" }],
  affectedAreas: [{ roomZoneId: "Lounge", affectedSquareFootage: 12 }],
  scopeItems: [],
};
const equipmentData = {
  psychrometricAssessment: { waterClass: 2, temperature: 24, humidity: 65 },
  scopeAreas: [{ name: "Lounge", length: 5, width: 4, height: 2.7, wetPercentage: 100 }],
  metrics: { totalAffectedArea: 42, waterRemovalTarget: 120, airMoversRequired: 5 },
};
const WATER_DERIVED = [
  "moistureReadings", "psychrometricAssessment", "scopeAreas", "equipmentSelection",
  "equipmentCostTotal", "estimatedDryingDuration", "waterClass", "targetTemperature",
  "targetHumidity", "affectedArea", "dehumidificationCapacity", "airmoversCount",
] as const;

const request = (body: unknown) => new NextRequest("http://localhost/api/reports/initial-entry", {
  method: "POST", body: JSON.stringify(body), headers: {
    "content-type": "application/json", "Idempotency-Key": "report-initial-synthetic-key",
  },
});

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.clearAllMocks();
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  mocks.session.mockResolvedValue({ user: { id: "synthetic-owner" } });
  mocks.user.mockResolvedValue({ id: "synthetic-owner", subscriptionStatus: "TRIAL", trialEndsAt: new Date("2099-01-01") });
  mocks.clientFind.mockResolvedValue(null);
  mocks.clientCreate.mockResolvedValue({ id: "synthetic-client" });
  mocks.create.mockResolvedValue({ id: "synthetic-report" });
  mocks.deduct.mockResolvedValue(undefined);
  mocks.refund.mockResolvedValue({ refunded: true });
  mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) => callback({
    report: { create: mocks.create }, inspection: { updateMany: mocks.inspectionUpdate },
    $executeRaw: async () => 0,
    $queryRaw: async (...args: unknown[]) => [await mocks.clientFind(...args)].filter(Boolean),
    client: { createManyAndReturn: async (a: { data: unknown[] }) => [await mocks.clientCreate({ ...a, data: a.data[0] })], update: mocks.clientUpdate },
    idempotencyRecord: { updateMany: mocks.idemComplete },
  }));
  mocks.idemComplete.mockResolvedValue({ count: 1 });
  mocks.idemFind.mockResolvedValue(null);
  mocks.inspectionWrite.mockResolvedValue({ ok: true, data: { inspectionManyWhere: { id: "synthetic-inspection" } } });
  mocks.inspectionFind.mockResolvedValue({ id: "synthetic-inspection", propertyAddress: "1 Test Street", propertyPostcode: "4000" });
  mocks.inspectionUpdate.mockResolvedValue({ count: 1 });
  mocks.firstSaved.mockResolvedValue(undefined);
});
afterEach(() => warn.mockRestore());

async function savedRow(extra: Record<string, unknown>) {
  const response = await POST(request({ ...base, ...extra }));
  expect(response.status).toBe(200);
  expect(mocks.create).toHaveBeenCalledOnce();
  return mocks.create.mock.calls[0][0].data as Record<string, unknown>;
}
const loggedEvents = () => warn.mock.calls.map((call) => {
  try { return JSON.parse(String(call[0])).event as string; } catch { return null; }
});

describe("RA-8899 PR2: the save takes its profile from jobType", () => {
  it("Biohazard saves a BH- title and report number and hazardType Biohazard", async () => {
    const data = await savedRow({ jobType: "BIOHAZARD" });
    expect(data.hazardType).toBe("Biohazard");
    expect(String(data.title)).toMatch(/^BH-/);
    expect(data.reportNumber).toBe(data.title);
  });

  it("Water saves a WD- title and report number and hazardType Water", async () => {
    const data = await savedRow({ jobType: "WATER" });
    expect(data.hazardType).toBe("Water");
    expect(String(data.title)).toMatch(/^WD-/);
    expect(data.reportNumber).toBe(data.title);
    expect(loggedEvents()).not.toContain("initial_entry_job_type_absent");
  });

  it("an absent jobType saves Water and logs initial_entry_job_type_absent", async () => {
    const data = await savedRow({});
    expect(data.hazardType).toBe("Water");
    expect(String(data.title)).toMatch(/^WD-/);
    expect(loggedEvents()).toContain("initial_entry_job_type_absent");
  });

  it.each([
    ["null", null], ["empty", ""], ["whitespace", "   "], ["a number", 42], ["true", true],
    ["an object", { id: "BIOHAZARD" }], ["lower case", "biohazard"], ["padded", " WATER "],
    ["Mould (not offered)", "MOULD"], ["Fire (not offered)", "FIRE"], ["unknown", "ASBESTOS"],
  ])("jobType %s returns 400 and writes nothing", async (_label, jobType) => {
    const response = await POST(request({ ...base, jobType, inspectionId: "synthetic-inspection" }));
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe("VALIDATION");
    expect(mocks.inspectionWrite).not.toHaveBeenCalled();
    expect(mocks.clientFind).not.toHaveBeenCalled();
    expect(mocks.clientCreate).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.deduct).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("a Biohazard payload carrying moisture readings and equipment stores none of it", async () => {
    const data = await savedRow({
      jobType: "BIOHAZARD", nirData,
      equipmentData: { ...equipmentData, equipmentSelection: [{ groupId: "lgr-85", quantity: 1 }], estimatedDryingDuration: 3 },
    });
    for (const column of WATER_DERIVED) expect(data[column], column).toBeNull();
  });

  it("the Water twin stores the same moisture readings and equipment data", async () => {
    const data = await savedRow({ jobType: "WATER", nirData, equipmentData });
    expect(JSON.parse(String(data.moistureReadings)).moistureReadings).toHaveLength(1);
    expect(JSON.parse(String(data.psychrometricAssessment)).waterClass).toBe(2);
    expect(JSON.parse(String(data.scopeAreas))[0].name).toBe("Lounge");
    expect(data.waterClass).toBe("2");
    expect(data.targetTemperature).toBe(24);
    expect(data.targetHumidity).toBe(65);
    expect(data.affectedArea).toBe(42);
    expect(data.dehumidificationCapacity).toBe(120);
    expect(data.airmoversCount).toBe(5);
  });

  it("a linked inspection stamped BIOHAZARD, saved as WATER, is accepted as Water", async () => {
    mocks.inspectionFind.mockResolvedValue({
      id: "synthetic-inspection", propertyAddress: "1 Test Street", propertyPostcode: "4000", claimType: "BIOHAZARD",
    });
    const data = await savedRow({ jobType: "WATER", inspectionId: "synthetic-inspection" });
    expect(data.hazardType).toBe("Water");
    expect(String(data.title)).toMatch(/^WD-/);
  });
});

describe("RA-8899 PR2: a remounted wizard recovers the saved job type", () => {
  const recovery = () => GET(new NextRequest("http://localhost/api/reports/initial-entry", {
    headers: { "Idempotency-Key": "report-initial-synthetic-key" },
  }));
  beforeEach(() => {
    mocks.idemFind.mockResolvedValue({
      scope: "synthetic-owner", key: "report-initial-synthetic-key", status: "COMPLETE",
      responseStatus: 200, responseBody: JSON.stringify({ initialEntry: true, report: { id: "synthetic-report" } }),
      expiresAt: new Date("2099-01-01"),
    });
  });

  it.each([
    ["Biohazard", "BIOHAZARD"], ["Water", "WATER"], ["Water Damage", "WATER"],
  ])("a saved hazardType %s recovers jobType %s", async (hazardType, jobType) => {
    mocks.reportFind.mockResolvedValue({ id: "synthetic-report", hazardType });
    const body = await (await recovery()).json();
    expect(body).toEqual({ state: "complete", reportId: "synthetic-report", jobType });
  });
});

