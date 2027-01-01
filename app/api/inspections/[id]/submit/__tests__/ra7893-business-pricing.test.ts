/**
 * RA-7893: a submitted inspection is estimated at the pricing of the
 * business it belongs to (resolveInspectionRates, keyed by the creator and
 * the creation time), never by a pricing lookup on the member's own id. When
 * that business cannot be proven, nothing is priced.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

// Fire walkthrough gate: not under test here (see lib/voice/fire-smoke/__tests__/gate.test.ts).
vi.mock("@/lib/voice/fire-smoke/server", () => ({
  checkFireSubmitGate: async () => ({ blocked: false }),
  claimSubmitWithFireGate: (db: unknown, _inspection: unknown, claim: (tx: unknown) => unknown) =>
    claim(db),
}));
vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));

vi.mock("@/lib/idempotency", () => ({
  withIdempotency: (
    _req: unknown,
    _userId: unknown,
    fn: (rawBody?: string) => Promise<Response>,
  ) => fn(),
}));

vi.mock("@/lib/auth/assert-tenancy", () => ({
  assertInspectionAssignedWrite: vi.fn().mockResolvedValue({
    ok: true,
    data: { inspectionManyWhere: { id: "insp-1" }, viaAssignment: false },
  }),
}));

vi.mock("@/lib/services/inspection/validate-submission", () => ({
  validateSubmissionPayload: vi.fn().mockReturnValue({ ok: true }),
}));
vi.mock("@/lib/nir-tiered-completion", () => ({
  validateTieredCompletion: vi.fn().mockReturnValue({
    canSubmit: true,
    missingCritical: [],
    missingSupplementary: [],
    warnings: [],
    summary: {},
  }),
}));
vi.mock("@/lib/compliance/make-safe-gate", () => ({
  checkMakeSafeGate: vi
    .fn()
    .mockResolvedValue({ canSubmit: true, blockers: [] }),
}));
vi.mock("@/lib/compliance/seed-make-safe", () => ({
  ensureMakeSafeSeeded: vi.fn().mockResolvedValue(false),
}));
vi.mock("@/lib/compliance/scope-variation-gate", () => ({
  checkScopeVariationGate: vi
    .fn()
    .mockResolvedValue({ canSubmit: true, blockers: [] }),
}));
vi.mock("@/lib/compliance/nz-moisture-gate", () => ({
  checkNzMoistureGate: vi.fn().mockResolvedValue({ warnings: [] }),
}));
vi.mock("@/lib/compliance/safework-notification-gate", () => ({
  checkSafeworkGate: vi.fn().mockResolvedValue({ notifications: [] }),
}));
vi.mock("@/lib/compliance/nzbs-compliance-gate", () => ({
  checkNzbsGate: vi
    .fn()
    .mockResolvedValue({ canSubmit: true, blockers: [], requiredClauses: [] }),
}));
vi.mock("@/lib/compliance/moisture-trend-anomaly", () => ({
  detectMoistureTrendAnomalies: vi
    .fn()
    .mockResolvedValue({ hasAnomalies: false, anomalies: [] }),
}));
vi.mock("@/lib/compliance/duplicate-detector", () => ({
  detectDuplicateJob: vi.fn().mockResolvedValue({ hasDuplicates: false }),
}));
vi.mock("@/lib/lifecycle/subscribers/next-action", () => ({
  onNextAction: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/evidence/submission-gate", () => ({
  validateSubmission: vi.fn().mockResolvedValue({ completionPercentage: 80 }),
}));
vi.mock("@/lib/nir-building-codes", () => ({
  getBuildingCodeRequirements: vi.fn().mockResolvedValue(null),
  checkBuildingCodeTriggers: vi.fn().mockReturnValue(null),
}));

const mockEstimateCosts = vi.fn();
const mockResolveInspectionRates = vi.fn();
vi.mock("@/lib/nir-cost-estimation", async (original) => ({
  ...(await original<typeof import("@/lib/nir-cost-estimation")>()),
  estimateCosts: (...a: unknown[]) => mockEstimateCosts(...a),
  resolveInspectionRates: (...a: unknown[]) => mockResolveInspectionRates(...a),
}));

const mockInspectionFindUnique = vi.fn();
const mockNotificationCreate = vi.fn().mockResolvedValue({});
const mockInspectionUpdateMany = vi.fn();
const mockInspectionUpdate = vi.fn().mockResolvedValue({});
const mockLiveTeacherFindFirst = vi.fn().mockResolvedValue(null);
const mockClassificationCreate = vi.fn();
const mockScopeItemCreateMany = vi.fn().mockResolvedValue({ count: 0 });
const mockScopeItemFindMany = vi.fn();
const mockLock = vi.fn().mockResolvedValue([]);
const mockCostEstimateDeleteMany = vi.fn().mockResolvedValue({ count: 0 });
const mockCostEstimateCreateMany = vi.fn().mockResolvedValue({ count: 0 });

vi.mock("@/lib/prisma", () => ({
  prisma: {
    inspection: {
      findUnique: (...a: unknown[]) => mockInspectionFindUnique(...a),
      updateMany: (...a: unknown[]) => mockInspectionUpdateMany(...a),
      update: (...a: unknown[]) => mockInspectionUpdate(...a),
    },
    liveTeacherSession: {
      findFirst: (...a: unknown[]) => mockLiveTeacherFindFirst(...a),
      update: vi.fn(),
    },
    pilotObservation: { create: vi.fn().mockResolvedValue({}) },
    auditLog: { create: vi.fn().mockResolvedValue({}) },
    notification: { create: (...a: unknown[]) => mockNotificationCreate(...a) },
    classification: {
      findFirst: async () => null,
      create: (...a: unknown[]) => mockClassificationCreate(...a),
    },
    $transaction: (fn: ((tx: unknown) => unknown) | Promise<unknown>[]) =>
      Array.isArray(fn) ? Promise.all(fn) : fn({
        classification: {
          findFirst: async () => null,
          create: (...a: unknown[]) => mockClassificationCreate(...a),
        },
        $queryRaw: (...a: unknown[]) => mockLock(...a),
        scopeItem: {
          createMany: (...a: unknown[]) => mockScopeItemCreateMany(...a),
          findMany: (...a: unknown[]) => mockScopeItemFindMany(...a),
        },
        costEstimate: {
          createMany: (...a: unknown[]) => mockCostEstimateCreateMany(...a),
          deleteMany: (...a: unknown[]) => mockCostEstimateDeleteMany(...a),
        },
      }),
    affectedArea: { update: vi.fn().mockResolvedValue({}) },
  },
}));

import { getServerSession } from "next-auth";
const mockGetServerSession = vi.mocked(getServerSession);

const CREATED_AT = new Date("2026-09-01T00:00:00Z");
const BUSINESS_RATES = { callOutFee: 150 };

const inspection = {
  id: "insp-1",
  userId: "member-1",
  createdAt: CREATED_AT,
  status: "DRAFT",
  claimType: "WATER",
  propertyAddress: "1 Test St",
  propertyPostcode: "4000",
  inspectionDate: new Date(),
  reportId: null,
  environmentalData: {
    id: "env-1",
    ambientTemperature: 22,
    humidityLevel: 55,
    dewPoint: 12,
    airCirculation: false,
  },
  moistureReadings: [
    {
      id: "mr-1",
      location: "Living room",
      surfaceType: "carpet",
      moistureLevel: 10,
      depth: "Surface",
    },
  ],
  affectedAreas: [
    {
      id: "area-1",
      roomZoneId: "Living room",
      affectedAreaSqm: 22,
      affectedSquareFootage: 236.8,
      waterSource: "Grey water",
      timeSinceLoss: 24,
      category: null,
      class: null,
    },
  ],
  scopeItems: [],
  photos: [],
  waterDamageClassification: null,
};

const params = { params: Promise.resolve({ id: "insp-1" }) };

function submit(): NextRequest {
  return new NextRequest("http://localhost/api/inspections/insp-1/submit", {
    method: "POST",
  });
}

function statusesWritten(): string[] {
  return mockInspectionUpdate.mock.calls.map(
    (call) => (call[0] as { data: { status?: string } }).data.status ?? "",
  );
}

describe("submit route — RA-7893 business pricing", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetServerSession.mockResolvedValue({
      user: { id: "member-1", email: "m@example.com" },
    } as never);
    mockInspectionFindUnique.mockResolvedValue({ ...inspection });
    mockInspectionUpdateMany.mockResolvedValue({ count: 1 });
    mockInspectionUpdate.mockResolvedValue({});
    mockClassificationCreate.mockImplementation(
      async ({ data }: { data: unknown }) => ({
        id: "class-1",
        ...(data as object),
      }),
    );
    mockScopeItemCreateMany.mockResolvedValue({ count: 0 });
    mockScopeItemFindMany.mockImplementation(async () => mockScopeItemCreateMany.mock.calls[0]?.[0].data ?? []);
    mockCostEstimateDeleteMany.mockResolvedValue({ count: 0 });
    mockCostEstimateCreateMany.mockResolvedValue({ count: 0 });
    mockLiveTeacherFindFirst.mockResolvedValue(null);
    mockEstimateCosts.mockResolvedValue({ items: [], contingency: 0 });
  });

  it("estimates at the business's rates, resolved from the creator and creation time", async () => {
    mockResolveInspectionRates.mockResolvedValue({
      ok: true,
      rates: BUSINESS_RATES,
    });
    const { POST } = await import("../route");
    const res = await POST(submit(), params);
    expect(res.status).toBe(200);

    expect(mockResolveInspectionRates).toHaveBeenCalledWith(
      "member-1",
      CREATED_AT,
    );
    expect(mockEstimateCosts).toHaveBeenCalledTimes(1);
    const [, , rates, userId] = mockEstimateCosts.mock.calls[0];
    expect(rates).toBe(BUSINESS_RATES);
    // No id handed over, so estimateCosts cannot look pricing up by itself.
    expect(userId).toBeNull();
    expect(statusesWritten()).toContain("ESTIMATED");
    // The answer says where the job ended up, not where it began.
    expect((await res.json()).status).toBe("ESTIMATED");
  });

  it("prices the scope items it saved, by the ids it saved them with", async () => {
    mockResolveInspectionRates.mockResolvedValue({ ok: true, rates: BUSINESS_RATES });
    const { POST } = await import("../route");
    expect((await POST(submit(), params)).status).toBe(200);

    const saved = mockScopeItemCreateMany.mock.calls[0][0].data as Array<{ id: string; description: string }>;
    const priced = mockEstimateCosts.mock.calls[0][0] as Array<{ id: string; description: string }>;
    expect(saved.length).toBeGreaterThan(1);
    expect(new Set(saved.map((item) => item.id)).size).toBe(saved.length);
    expect(priced.map(({ id, description }) => ({ id, description }))).toEqual(
      saved.map(({ id, description }) => ({ id, description })),
    );
  });

  it("prices work added before submitting too, in place of an earlier estimate", async () => {
    mockResolveInspectionRates.mockResolvedValue({ ok: true, rates: BUSINESS_RATES });
    const added = { id: "by-hand", itemType: "call_out_fee", description: "Call-out" };
    mockScopeItemFindMany.mockImplementation(async () => [
      added,
      ...(mockScopeItemCreateMany.mock.calls[0]?.[0].data ?? []),
    ]);
    const { POST } = await import("../route");
    expect((await POST(submit(), params)).status).toBe(200);

    expect(mockScopeItemFindMany.mock.lastCall?.[0].where).toEqual({ inspectionId: "insp-1", isSelected: true });
    expect(mockEstimateCosts.mock.calls[0][0][0]).toEqual(added);
    // Both times, the scope is read while nobody else can price the job.
    const [locked, read] = [mockLock, mockScopeItemFindMany].map((mock) => mock.mock.invocationCallOrder);
    expect(locked).toHaveLength(2);
    expect(read).toHaveLength(2);
    expect([locked[0] < read[0], read[0] < locked[1], locked[1] < read[1]]).toEqual([true, true, true]);
    // The project manager's own line stays.
    expect(mockCostEstimateDeleteMany).toHaveBeenCalledExactlyOnceWith({
      where: { inspectionId: "insp-1", OR: [{ lineKind: null }, { lineKind: { not: "SPM" } }] },
    });
  });

  it("prices nothing when the inspection's business cannot be proven", async () => {
    mockResolveInspectionRates.mockResolvedValue({ ok: false });
    const { POST } = await import("../route");
    const res = await POST(submit(), params);
    expect(res.status).toBe(200);

    expect(mockEstimateCosts).not.toHaveBeenCalled();
    expect(mockCostEstimateCreateMany).not.toHaveBeenCalled();
    expect(statusesWritten()).toContain("SCOPED");
    expect(statusesWritten()).not.toContain("ESTIMATED");
    expect((await res.json()).status).toBe("SCOPED");
  });

  it.each([
    ["refused", { status: "error", error: "MYOB said no." }, "MYOB said no."],
    ["took part of", { status: "success", warning: "Add Drying there." }, "Add Drying there."],
    ["has an older copy of", { status: "skipped", alreadySent: true, error: "It has changed since." }, "It has changed since."],
    ["named", { provider: "MYOB", status: "skipped", error: "Not ready." }, "MYOB: Not ready."],
    ["took", { status: "success" }, null],
  ])("tells the person who submitted when a connected system %s the job", async (_what, result, message) => {
    const fetchSpy = vi.spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response(JSON.stringify({ results: [result] })));
    mockInspectionFindUnique.mockResolvedValue({ ...inspection, reportId: "report-1" });
    mockResolveInspectionRates.mockResolvedValue({ ok: true, rates: BUSINESS_RATES });
    const { POST } = await import("../route");
    expect((await POST(submit(), params)).status).toBe(200);
    await vi.waitFor(() => expect(fetchSpy).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    const told = mockNotificationCreate.mock.calls.map(([{ data }]) => data).filter((d) => d.type === "WARNING");
    expect(told).toEqual(message ? [expect.objectContaining({ userId: "member-1", message })] : []);
    fetchSpy.mockRestore();
  });

  it.each([
    ["couldn't be reached", () => Promise.reject(new TypeError("no connection")), "couldn't be reached"],
    ["refused it", async () => new Response(JSON.stringify({ error: { message: "The scope has changed." } }), { status: 409 }), "The scope has changed."],
    ["failed on it", async () => new Response(JSON.stringify({ error: { message: "P2024 pool" } }), { status: 500 }), "may not have reached"],
  ])("tells the person who submitted when the sync %s", async (_what, answer, message) => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(answer);
    mockInspectionFindUnique.mockResolvedValue({ ...inspection, reportId: "report-1" });
    mockResolveInspectionRates.mockResolvedValue({ ok: true, rates: BUSINESS_RATES });
    const { POST } = await import("../route");
    expect((await POST(submit(), params)).status).toBe(200);
    await vi.waitFor(() => {
      const [told, ...more] = mockNotificationCreate.mock.calls.map(([{ data }]) => data).filter((d) => d.type === "WARNING");
      expect(told.message).toContain(message);
      expect(told.message).not.toContain("P2024");
      expect(more).toEqual([]);
    });
    fetchSpy.mockRestore();
  });

  // RA-8281 (B2): a blocked estimate (a price-list rate is not set) is not
  // saved. The inspection stays SCOPED and the linked report is not synced.
  it("saves nothing and stays SCOPED when the estimate is blocked by an unset rate", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("{}"));
    mockInspectionFindUnique.mockResolvedValue({
      ...inspection,
      reportId: "report-1",
    });
    mockResolveInspectionRates.mockResolvedValue({
      ok: true,
      rates: { callOutFee: null },
    });
    mockEstimateCosts.mockResolvedValue({
      status: "blocked",
      items: [
        {
          description: "Call-out",
          quantity: 1,
          rate: null,
          subtotal: null,
          pricingStatus: "rate_not_set",
          rateField: "callOutFee",
        },
      ],
      subtotal: null,
      contingency: null,
      total: null,
      totalNote: "Total not available: rate not set",
      missing: [{ field: "callOutFee", note: "Rate not set." }],
      currency: "AUD",
    });
    const { POST } = await import("../route");
    const res = await POST(submit(), params);
    expect(res.status).toBe(200);

    expect(mockEstimateCosts).toHaveBeenCalledTimes(1);
    expect(mockCostEstimateCreateMany).not.toHaveBeenCalled();
    expect(statusesWritten()).toContain("SCOPED");
    expect(statusesWritten()).not.toContain("ESTIMATED");
    expect(
      fetchSpy.mock.calls.filter(([url]) => String(url).includes("nir-sync")),
    ).toHaveLength(0);
    fetchSpy.mockRestore();
  });

  describe("linked report sync", () => {
    const syncCalls = (spy: ReturnType<typeof vi.spyOn>) =>
      spy.mock.calls.filter(([url]) => String(url).includes("nir-sync"));

    it("does not sync the linked report when nothing was priced", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(new Response("{}"));
      mockInspectionFindUnique.mockResolvedValue({
        ...inspection,
        reportId: "report-1",
      });
      mockResolveInspectionRates.mockResolvedValue({ ok: false });
      const { POST } = await import("../route");

      expect((await POST(submit(), params)).status).toBe(200);
      expect(syncCalls(fetchSpy)).toHaveLength(0);
      fetchSpy.mockRestore();
    });

    it("does not sync the linked report when pricing throws", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(new Response("{}"));
      mockInspectionFindUnique.mockResolvedValue({
        ...inspection,
        reportId: "report-1",
      });
      mockResolveInspectionRates.mockRejectedValue(
        new Error("pricing lookup failed"),
      );
      const { POST } = await import("../route");

      expect((await POST(submit(), params)).status).toBe(200);
      expect(mockCostEstimateCreateMany).not.toHaveBeenCalled();
      expect(syncCalls(fetchSpy)).toHaveLength(0);
      fetchSpy.mockRestore();
    });

    it("still syncs the linked report once the inspection is priced", async () => {
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(new Response("{}"));
      mockInspectionFindUnique.mockResolvedValue({
        ...inspection,
        reportId: "report-1",
      });
      mockResolveInspectionRates.mockResolvedValue({
        ok: true,
        rates: BUSINESS_RATES,
      });
      const { POST } = await import("../route");

      expect((await POST(submit(), params)).status).toBe(200);
      expect(syncCalls(fetchSpy)).toHaveLength(1);
      fetchSpy.mockRestore();
    });
  });
});
