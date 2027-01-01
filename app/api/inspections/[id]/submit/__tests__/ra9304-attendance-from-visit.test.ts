/**
 * RA-9304: a job logged through office intake has no inspection date, and no
 * screen lets anyone add one, so its submit was always refused. The arrival a
 * technician recorded on a site visit IS the attendance, so submit uses its
 * calendar date. A job where nobody recorded an arrival is still refused:
 * the date is never taken from the clock, the booking or the job's creation.
 *
 * Harness copied from site-visit-open.test.ts (RA-8498), except that the real
 * validateTieredCompletion runs, because it owns the refusal under test.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { expectRefused } from "@/tests/helpers/expect-refused";

vi.mock("@/lib/voice/fire-smoke/server", () => ({
  checkFireSubmitGate: async () => ({ blocked: false }),
  claimSubmitWithFireGate: (db: unknown, _inspection: unknown, claim: (tx: unknown) => unknown) =>
    claim(db),
}));
const mockAfter = vi.fn();
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (task: () => unknown) => mockAfter(task),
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
    data: { inspectionManyWhere: { id: "insp-1" }, viaAssignment: true },
  }),
}));
vi.mock("@/lib/services/inspection/validate-submission", () => ({
  validateSubmissionPayload: vi.fn().mockReturnValue({ ok: true }),
}));
vi.mock("@/lib/compliance/make-safe-gate", () => ({
  checkMakeSafeGate: vi.fn().mockResolvedValue({ canSubmit: true, blockers: [] }),
}));
vi.mock("@/lib/compliance/seed-make-safe", () => ({
  ensureMakeSafeSeeded: vi.fn().mockResolvedValue(false),
}));
vi.mock("@/lib/compliance/scope-variation-gate", () => ({
  checkScopeVariationGate: vi.fn().mockResolvedValue({ canSubmit: true, blockers: [] }),
}));
vi.mock("@/lib/compliance/nz-moisture-gate", () => ({
  checkNzMoistureGate: vi.fn().mockResolvedValue({ warnings: [] }),
}));
vi.mock("@/lib/compliance/safework-notification-gate", () => ({
  checkSafeworkGate: vi.fn().mockResolvedValue({ notifications: [] }),
}));
vi.mock("@/lib/compliance/nzbs-compliance-gate", () => ({
  checkNzbsGate: vi.fn().mockResolvedValue({ canSubmit: true, blockers: [], requiredClauses: [] }),
}));
vi.mock("@/lib/compliance/moisture-trend-anomaly", () => ({
  detectMoistureTrendAnomalies: vi.fn().mockResolvedValue({ hasAnomalies: false, anomalies: [] }),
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
vi.mock("@/lib/integrations/zoho/queue", () => ({
  scheduleZohoInspectionPush: vi.fn(),
}));
vi.mock("@/lib/analytics/first-report-saved", () => ({
  recordFirstReportSaved: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/pulse/notify-client-change", () => ({
  notifyClientStepChange: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/nir-building-codes", () => ({
  getBuildingCodeRequirements: vi.fn().mockResolvedValue(null),
  checkBuildingCodeTriggers: vi.fn().mockReturnValue(null),
}));
vi.mock("@/lib/nir-cost-estimation", () => ({
  estimateCosts: vi.fn().mockResolvedValue({ items: [], contingency: 0 }),
  resolveInspectionRates: vi.fn().mockResolvedValue({ ok: false }),
}));

const mockNotice = vi.fn();
vi.mock("@/lib/office-notice/submit-notice", () => ({
  notifyOfficeOfSubmittedVisit: (...a: unknown[]) => mockNotice(...a),
}));

const mockInspectionFindUnique = vi.fn();
const mockInspectionUpdateMany = vi.fn();
const mockVisitFindFirst = vi.fn();
const mockUserFindUnique = vi.fn();
vi.mock("@/lib/prisma", () => ({
  prisma: {
    sketchRoom: { findMany: async () => [] },
    inspection: {
      findUnique: (...a: unknown[]) => mockInspectionFindUnique(...a),
      updateMany: (...a: unknown[]) => mockInspectionUpdateMany(...a),
      update: vi.fn().mockResolvedValue({}),
    },
    siteVisit: { findFirst: (...a: unknown[]) => mockVisitFindFirst(...a) },
    user: { findUnique: (...a: unknown[]) => mockUserFindUnique(...a) },
    liveTeacherSession: { findFirst: vi.fn().mockResolvedValue(null), update: vi.fn() },
    pilotObservation: { create: vi.fn().mockResolvedValue({}) },
    auditLog: { create: vi.fn().mockResolvedValue({}) },
    classification: { findFirst: async () => null, create: vi.fn() },
    $transaction: (fn: (tx: unknown) => unknown) =>
      fn({ classification: { findFirst: async () => null, create: vi.fn().mockResolvedValue({ id: "c-1" }) } }),
    affectedArea: { update: vi.fn().mockResolvedValue({}) },
    scopeItem: { createMany: vi.fn().mockResolvedValue({ count: 0 }) },
    costEstimate: { createMany: vi.fn().mockResolvedValue({ count: 0 }) },
  },
}));

import { getServerSession } from "next-auth";
const mockGetServerSession = vi.mocked(getServerSession);

const inspection = {
  id: "insp-1",
  userId: "owner-1",
  createdAt: new Date("2026-11-01T00:00:00Z"),
  updatedAt: new Date("2026-11-20T00:00:00Z"),
  status: "DRAFT",
  claimType: null,
  inspectionNumber: "NIR-2026-11-0042",
  technicianName: "Sam Field",
  propertyAddress: "12 Sample Street",
  propertyPostcode: "2150",
  inspectionDate: null as Date | null,
  reportId: null,
  environmentalData: null,
  moistureReadings: [],
  affectedAreas: [{ id: "a-1", roomZoneId: "Lounge", waterSource: "Clean Water" }],
  scopeItems: [],
  photos: [{ id: "p-1", photoStage: null, url: "https://example.com/p-1.jpg" }],
  evidenceItems: [],
  siteVisits: [] as Array<{ visitNumber: number }>,
};

const params = { params: Promise.resolve({ id: "insp-1" }) };
const submit = () =>
  new NextRequest("http://localhost/api/inspections/insp-1/submit", { method: "POST" });

const claimData = () => mockInspectionUpdateMany.mock.calls[0][0].data;

describe("submit route: RA-9304 attendance date from the site visit", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetServerSession.mockResolvedValue({
      user: { id: "tech-1", name: "Sam Field", email: "tech@example.com" },
    } as never);
    mockInspectionFindUnique.mockResolvedValue({ ...inspection });
    mockInspectionUpdateMany.mockResolvedValue({ count: 1 });
    mockNotice.mockResolvedValue(undefined);
    mockVisitFindFirst.mockResolvedValue({ arrivedAt: new Date("2026-11-19T22:30:00Z") });
    mockUserFindUnique.mockResolvedValue({ organization: { timezone: "Australia/Sydney" } });
  });

  it("submits a job with no date, saving the arrival's own calendar day", async () => {
    const { POST } = await import("../route");
    const res = await POST(submit(), params);
    expect(res.status).toBe(200);
    // 22:30 UTC on the 19th is 9:30 am on the 20th in Sydney. Stored as the
    // form stores a typed date: that day at UTC midnight.
    expect(claimData().inspectionDate).toEqual(new Date("2026-11-20T00:00:00.000Z"));
  });

  it("reads the day in the business's own timezone", async () => {
    mockUserFindUnique.mockResolvedValue({ organization: { timezone: "Australia/Perth" } });
    mockVisitFindFirst.mockResolvedValue({ arrivedAt: new Date("2026-11-19T15:30:00Z") });
    const { POST } = await import("../route");
    await POST(submit(), params);
    // 11:30 pm on the 19th in Perth, already the 20th in Sydney.
    expect(claimData().inspectionDate).toEqual(new Date("2026-11-19T00:00:00.000Z"));
  });

  it("asks for this job's earliest recorded arrival only", async () => {
    const { POST } = await import("../route");
    await POST(submit(), params);
    expect(mockVisitFindFirst).toHaveBeenCalledWith({
      where: { inspectionId: "insp-1", arrivedAt: { not: null } },
      orderBy: { arrivedAt: "asc" },
      select: { arrivedAt: true },
    });
  });

  it("still refuses, before any write, when nobody recorded an arrival", async () => {
    mockVisitFindFirst.mockResolvedValue(null);
    const { POST } = await import("../route");
    const res = await POST(submit(), params);
    await expectRefused(res, 400, /inspectionDate/);
    expect(mockInspectionUpdateMany).not.toHaveBeenCalled();
  });

  it("never replaces a date somebody typed", async () => {
    mockInspectionFindUnique.mockResolvedValue({
      ...inspection,
      inspectionDate: new Date("2026-11-02T00:00:00Z"),
    });
    const { POST } = await import("../route");
    const res = await POST(submit(), params);
    expect(res.status).toBe(200);
    expect(mockVisitFindFirst).not.toHaveBeenCalled();
    expect(claimData()).not.toHaveProperty("inspectionDate");
  });
});
