import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { NextRequest } from "next/server";

/**
 * RA-8899: every report writer that writes water-frame wording refuses a
 * Biohazard job with a 422 CLAIM_TYPE_WRITER_UNAVAILABLE, before any credit is
 * taken and before any model call. The table below is driven by WRITER_ROUTES,
 * so a new writer added to that list has no row here and fails the "has a table
 * row" test until one is written.
 *
 * Each row has a Water twin. The Water twin proves the spy that "was not
 * called" on the Biohazard path really is reachable: a spy that never fires
 * in either case would prove nothing.
 */

// ---------------------------------------------------------------------------
// Spies (hoisted so the vi.mock factories can reach them)
// ---------------------------------------------------------------------------
const h = vi.hoisted(() => ({
  reportFind: vi.fn(),
  reportUpdate: vi.fn(),
  reportCreate: vi.fn(),
  userUpdateMany: vi.fn(),
  resolveKey: vi.fn(),
  callAIProvider: vi.fn(),
  generateClientSummary: vi.fn(),
  generateSynopsis: vi.fn(),
  analyseTechReport: vi.fn(),
  generateEnhanced: vi.fn(),
  generateDetailed: vi.fn(),
  llmReview: vi.fn(),
  forensicPdf: vi.fn(),
  canCreateReport: vi.fn(),
  deductCredits: vi.fn(),
  refundCredits: vi.fn(),
}));

vi.mock("next-auth", () => ({
  getServerSession: vi
    .fn()
    .mockResolvedValue({ user: { id: "user_a", name: "Tech" } }),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/auth/get-api-session", () => ({
  getApiSession: vi.fn().mockResolvedValue({ user: { id: "user_a" } }),
}));
vi.mock("@/lib/rate-limiter", () => ({
  applyRateLimit: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/lib/idempotency", () => ({
  withIdempotency: (
    req: NextRequest,
    _key: string,
    fn: (raw: string) => Promise<Response>,
  ) => req.text().then(fn),
}));
vi.mock("@/lib/billing/subscription-gate", () => ({
  hasActiveSubscription: vi.fn().mockResolvedValue(true),
  requireActiveSubscription: vi.fn().mockResolvedValue(null),
  isEffectivePlanCurrent: vi.fn().mockReturnValue(true),
}));
vi.mock("@/lib/billing/paid-base-plan", () => ({
  requirePaidBasePlan: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/lib/organization-credits", () => ({
  getResourceTenant: vi
    .fn()
    .mockResolvedValue({ ownerId: "user_a", organizationId: null }),
  resourceBillsToCaller: vi.fn().mockResolvedValue(true),
  // A trial balance, so client-summary takes a credit on the Water path.
  getEffectiveSubscriptionForResource: vi
    .fn()
    .mockResolvedValue({ id: "user_a", subscriptionStatus: "TRIAL" }),
}));
vi.mock("@/lib/pricing/report-pricing", async () => {
  const { BASE_RATE_FIELDS } = await import("@/lib/pricing/rate-not-set");
  const pricingConfig = Object.fromEntries(
    BASE_RATE_FIELDS.map((f: string) => [f, 50]),
  );
  return {
    resolveReportPricing: vi.fn().mockResolvedValue({ ok: true, pricingConfig }),
  };
});
vi.mock("@/lib/auth/redact-money", async (original) => ({
  ...(await original<typeof import("@/lib/auth/redact-money")>()),
  canSeeMoney: vi.fn().mockResolvedValue(true),
  assertMoneyViewer: vi.fn().mockResolvedValue({ ok: true }),
  moneySafe: vi.fn(async (_s: unknown, value: unknown) => value),
}));
vi.mock("@/lib/reports/report-equipment-response", () => ({
  withCurrentEquipment: vi.fn(async (r: unknown) => r),
}));
vi.mock("@/lib/analytics/track", () => ({
  track: vi.fn().mockResolvedValue(undefined),
  isFirstTime: vi.fn().mockResolvedValue(false),
}));
vi.mock("@/lib/analytics/first-report-saved", () => ({
  recordFirstReportSaved: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/observability", () => ({ reportError: vi.fn() }));
vi.mock("@/lib/standards-retrieval", () => ({
  retrieveRelevantStandards: vi
    .fn()
    .mockResolvedValue({ documents: [], degraded: false }),
  buildStandardsContextPrompt: vi.fn().mockReturnValue(""),
}));
vi.mock("@/lib/rag/retrieve", () => ({
  retrieveForCitation: vi.fn().mockResolvedValue([]),
  retrieveForReasoning: vi.fn().mockResolvedValue([]),
  formatChunksAsContext: vi.fn().mockReturnValue(""),
}));
vi.mock("@/lib/knowledge", () => ({
  expandContext: vi.fn().mockResolvedValue({ nodes: [] }),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: {
      findUnique: vi.fn().mockResolvedValue({
        id: "user_a",
        name: "Tech",
        email: "tech@example.com",
        subscriptionStatus: "TRIAL",
        creditsRemaining: 5,
        totalCreditsUsed: 0,
        organization: { country: "AU" },
        pricingConfig: null,
      }),
      updateMany: (...a: unknown[]) => h.userUpdateMany(...a),
    },
    report: {
      findUnique: (...a: unknown[]) => h.reportFind(...a),
      findFirst: (...a: unknown[]) => h.reportFind(...a),
      update: (...a: unknown[]) => h.reportUpdate(...a),
      create: (...a: unknown[]) => h.reportCreate(...a),
      count: vi.fn().mockResolvedValue(1),
    },
    scope: { findFirst: vi.fn().mockResolvedValue(null) },
    estimate: { findFirst: vi.fn().mockResolvedValue(null) },
    inspection: { findUnique: vi.fn().mockResolvedValue(null) },
    featureEntitlement: { findFirst: vi.fn().mockResolvedValue(null) },
  },
}));

vi.mock("@/lib/ai/resolve-workspace-ai-key", async (original) => ({
  ...(await original<typeof import("@/lib/ai/resolve-workspace-ai-key")>()),
  resolveWorkspaceAiKey: (...a: unknown[]) => h.resolveKey(...a),
}));
vi.mock("@/lib/ai-provider", () => ({
  getLatestAIIntegration: vi.fn().mockResolvedValue(null),
  callAIProvider: (...a: unknown[]) => h.callAIProvider(...a),
}));
vi.mock("../generate-inspection-report/provider", () => ({
  resolveReportProvider: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/lib/anthropic", () => ({
  generateDetailedReport: (...a: unknown[]) => h.generateDetailed(...a),
}));
vi.mock("@/lib/services/ai/generate-client-summary", () => ({
  generateClientSummaryService: (...a: unknown[]) =>
    h.generateClientSummary(...a),
}));
vi.mock("@/lib/services/ai/report-synopsis", () => ({
  generateReportSynopsis: (...a: unknown[]) => h.generateSynopsis(...a),
}));
vi.mock("@/lib/services/ai/analyse-technician-report", () => ({
  analyseTechnicianReport: (...a: unknown[]) => h.analyseTechReport(...a),
}));
vi.mock("@/lib/services/ai/generate-enhanced-report", async (original) => ({
  ...(await original<
    typeof import("@/lib/services/ai/generate-enhanced-report")
  >()),
  generateEnhancedReport: (...a: unknown[]) => h.generateEnhanced(...a),
}));
vi.mock("@/lib/services/weakness-detection/llm-contradiction-check", () => ({
  llmContradictionChecker: { review: (...a: unknown[]) => h.llmReview(...a) },
}));
vi.mock("@/lib/generate-forensic-report-pdf", () => ({
  generateForensicReportPDF: (...a: unknown[]) => h.forensicPdf(...a),
}));
vi.mock("@/lib/report-limits", () => ({
  canCreateReport: (...a: unknown[]) => h.canCreateReport(...a),
  deductCreditsAndTrackUsage: (...a: unknown[]) => h.deductCredits(...a),
  refundCreditsAndTrackUsage: (...a: unknown[]) => h.refundCredits(...a),
}));

import { WRITER_ROUTES } from "@/lib/claims/writer-guard";
import { POST as postInspectionReport } from "../generate-inspection-report/route";
import { POST as postScopeOfWorks } from "../generate-scope-of-works/route";
import { POST as postCostEstimation } from "../generate-cost-estimation/route";
import { POST as postEnhanced } from "../generate-enhanced/route";
import { POST as postAnalyseTech } from "../analyze-technician-report/route";
import { POST as postCreate } from "../route";
import { POST as postClientSummary } from "../[id]/client-summary/route";
import { POST as postSynopsis } from "../[id]/synopsis/route";
import { POST as postDetailed } from "../[id]/generate-detailed/route";
import { GET as getForensicPdf } from "../[id]/generate-forensic-pdf/route";
import { POST as postWeakness } from "../[id]/weakness-check/route";
import { prisma as database } from "@/lib/prisma";

// A save is one transaction: here, on the same stand-in.
Object.assign(database, {
  $transaction: (run: (tx: unknown) => unknown) => run(database),
  $queryRaw: async () => [],
});

// ---------------------------------------------------------------------------
// Fixtures and helpers
// ---------------------------------------------------------------------------
type WriterRoute = (typeof WRITER_ROUTES)[number];

/** One report row that satisfies the field reads of every writer route. */
function reportFixture(hazardType: string | null, claimType: string | null) {
  return {
    id: "rep_a",
    userId: "user_a",
    createdAt: new Date("2026-10-10T00:00:00Z"),
    reportNumber: "RA-1",
    title: "Job",
    hazardType,
    clientName: "Pat",
    propertyAddress: "1 Test St, Brisbane QLD",
    propertyPostcode: "4000",
    waterCategory: "2",
    waterClass: "2",
    affectedArea: 20,
    estimatedDryingTime: 4,
    estimatedDryingDuration: 4,
    sourceOfWater: "Burst pipe",
    safetyHazards: null,
    biologicalMouldDetected: false,
    biologicalMouldCategory: null,
    technicianFieldReport: "Technician notes about the job.",
    technicianReportAnalysis: null,
    reportInstructions: null,
    incidentDate: null,
    technicianAttendanceDate: null,
    tier1Responses: null,
    tier2Responses: null,
    tier3Responses: null,
    psychrometricAssessment: null,
    scopeAreas: null,
    scopeOfWorksData: null,
    scopeOfWorksDocument: null,
    equipmentSelection: null,
    reportDepthLevel: "Enhanced",
    clientSummaryCache: null,
    clientSummaryCachedAt: null,
    aiSynopsis: null,
    aiSynopsisAt: null,
    totalCost: null,
    estimates: [],
    user: { name: "Tech", email: "tech@example.com" },
    client: { name: "Pat", email: null, phone: null, company: "Acme" },
    authorityForms: [],
    inspection: {
      claimType,
      propertyCountry: "AU",
      propertyPostcode: "4000",
      scopeItems: [],
    },
  };
}

function json(url: string, body: unknown) {
  return new NextRequest(`http://localhost${url}`, {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
}

const idParams = { params: Promise.resolve({ id: "rep_a" }) };

/** What a caller of one writer sends, and what a writer is expected to touch. */
interface Row {
  /** The route string the refusal log line carries. */
  logRoute: string;
  call: () => Promise<Response>;
  /** Model spies: never called for Biohazard, called for Water. Empty = no model call. */
  models: () => Mock[];
  /** Credit spies: never called for Biohazard; called for Water when `waterTakesCredit`. */
  credits: () => Mock[];
  waterTakesCredit: boolean;
  /**
   * A spy that fires only once the writer is past the guard. It is the positive
   * control for a route with no model call, and a second one for the rest.
   */
  reached?: () => Mock;
  /**
   * generate-enhanced looks up the workspace key before it can fetch the
   * report, so the guard runs after the lookup. A key lookup spends nothing,
   * so it is the one call allowed before the refusal.
   */
  keyLookedUpBeforeGuard?: boolean;
  /** True when the route reads the report's linked inspection. */
  readsInspection: boolean;
  /** Why the route has no model spy, when it has none. */
  noModelReason?: string;
}

const ROWS: Record<WriterRoute, Row> = {
  "app/api/reports/generate-inspection-report/route.ts": {
    logRoute: "reports/generate-inspection-report",
    // "optimised" is the only depth that calls the model; basic and enhanced
    // build the report from stored data.
    call: () =>
      postInspectionReport(
        json("/api/reports/generate-inspection-report", {
          reportId: "rep_a",
          reportType: "optimised",
        }),
      ),
    models: () => [h.callAIProvider],
    credits: () => [],
    waterTakesCredit: false,
    reached: () => h.reportUpdate,
    readsInspection: true,
  },
  "app/api/reports/generate-scope-of-works/route.ts": {
    logRoute: "reports/generate-scope-of-works",
    call: () =>
      postScopeOfWorks(
        json("/api/reports/generate-scope-of-works", { reportId: "rep_a" }),
      ),
    models: () => [],
    noModelReason: "builds the scope deterministically, no model call",
    credits: () => [],
    waterTakesCredit: false,
    reached: () => h.reportUpdate,
    readsInspection: true,
  },
  "app/api/reports/generate-cost-estimation/route.ts": {
    logRoute: "reports/generate-cost-estimation",
    call: () =>
      postCostEstimation(
        json("/api/reports/generate-cost-estimation", { reportId: "rep_a" }),
      ),
    models: () => [],
    noModelReason: "builds the estimate deterministically, no model call",
    credits: () => [],
    waterTakesCredit: false,
    reached: () => h.reportUpdate,
    readsInspection: true,
  },
  "app/api/reports/generate-enhanced/route.ts": {
    logRoute: "reports/generate-enhanced",
    // With a reportId the report already exists, so no credit is taken for it.
    // The new-report path (credit taken) has its own test below.
    call: () =>
      postEnhanced(
        json("/api/reports/generate-enhanced", {
          reportId: "rep_a",
          technicianNotes: "Burst pipe in the laundry.",
        }),
      ),
    models: () => [h.generateEnhanced],
    credits: () => [h.deductCredits, h.canCreateReport],
    waterTakesCredit: false,
    keyLookedUpBeforeGuard: true,
    reached: () => h.reportUpdate,
    readsInspection: true,
  },
  "app/api/reports/analyze-technician-report/route.ts": {
    logRoute: "reports/analyze-technician-report",
    call: () =>
      postAnalyseTech(
        json("/api/reports/analyze-technician-report", { reportId: "rep_a" }),
      ),
    models: () => [h.analyseTechReport],
    credits: () => [],
    waterTakesCredit: false,
    reached: () => h.reportUpdate,
    readsInspection: true,
  },
  "app/api/reports/route.ts": {
    logRoute: "reports",
    // Create reads no stored report: the claim type comes from body.hazardType.
    call: () =>
      postCreate(
        json("/api/reports", {
          title: "Job",
          clientName: "Pat",
          propertyAddress: "1 Test St",
          waterCategory: "2",
          waterClass: "2",
          hazardType: currentHazardType,
        }),
      ),
    models: () => [h.generateDetailed],
    credits: () => [h.canCreateReport, h.deductCredits],
    waterTakesCredit: true,
    reached: () => h.reportCreate,
    readsInspection: false,
  },
  "app/api/reports/[id]/client-summary/route.ts": {
    logRoute: "reports/[id]/client-summary",
    call: () =>
      postClientSummary(
        json("/api/reports/rep_a/client-summary", {}),
        idParams,
      ),
    models: () => [h.generateClientSummary],
    // A trial balance is charged through prisma.user.updateMany.
    credits: () => [h.userUpdateMany],
    waterTakesCredit: true,
    reached: () => h.reportUpdate,
    readsInspection: true,
  },
  "app/api/reports/[id]/synopsis/route.ts": {
    logRoute: "reports/[id]/synopsis",
    call: () =>
      postSynopsis(json("/api/reports/rep_a/synopsis", {}), idParams),
    models: () => [h.generateSynopsis],
    credits: () => [],
    waterTakesCredit: false,
    reached: () => h.reportUpdate,
    readsInspection: true,
  },
  "app/api/reports/[id]/generate-detailed/route.ts": {
    logRoute: "reports/[id]/generate-detailed",
    call: () =>
      postDetailed(json("/api/reports/rep_a/generate-detailed", {}), idParams),
    models: () => [],
    noModelReason: "builds a PDF with pdf-lib, no model call",
    credits: () => [],
    waterTakesCredit: false,
    // No spy fires past the guard here; the Water twin checks for a PDF body.
    readsInspection: true,
  },
  "app/api/reports/[id]/generate-forensic-pdf/route.ts": {
    logRoute: "reports/[id]/generate-forensic-pdf",
    call: () =>
      getForensicPdf(
        new NextRequest("http://localhost/api/reports/rep_a/generate-forensic-pdf"),
        idParams,
      ),
    models: () => [],
    noModelReason:
      "the PDF generator is deterministic; the key only feeds standards retrieval",
    credits: () => [],
    waterTakesCredit: false,
    reached: () => h.forensicPdf,
    readsInspection: true,
  },
  "app/api/reports/[id]/weakness-check/route.ts": {
    logRoute: "reports/[id]/weakness-check",
    call: () =>
      postWeakness(json("/api/reports/rep_a/weakness-check", {}), idParams),
    models: () => [h.llmReview],
    credits: () => [],
    waterTakesCredit: false,
    reached: () => h.llmReview,
    readsInspection: true,
  },
};

/** The create route reads the claim type from the request body, not a stored report. */
let currentHazardType: string | null = "Water";

function setReport(hazardType: string | null, claimType: string | null = null) {
  currentHazardType = hazardType;
  const report = reportFixture(hazardType, claimType);
  h.reportFind.mockResolvedValue(report);
  h.reportUpdate.mockResolvedValue(report);
  h.reportCreate.mockResolvedValue(report);
}

let warn: ReturnType<typeof vi.spyOn>;

/** The claim_type_writer_refused lines written so far, parsed. */
function refusalLogs(): Array<{ event: string; route: string; profile: string }> {
  return warn.mock.calls
    .map((c) => {
      try {
        return JSON.parse(String(c[0]));
      } catch {
        return null;
      }
    })
    .filter((l) => l && l.event === "claim_type_writer_refused");
}

async function expectRefused(res: Response) {
  expect(res.status).toBe(422);
  const body = await res.json();
  expect(body.error.code).toBe("CLAIM_TYPE_WRITER_UNAVAILABLE");
  expect(typeof body.error.message).toBe("string");
  expect(body.error.message.length).toBeGreaterThan(0);
}

function expectNothingSpent(row: Row) {
  for (const spy of row.models()) expect(spy).not.toHaveBeenCalled();
  for (const spy of row.credits()) expect(spy).not.toHaveBeenCalled();
  expect(h.deductCredits).not.toHaveBeenCalled();
  if (!row.keyLookedUpBeforeGuard) expect(h.resolveKey).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});

  setReport("Water");
  h.resolveKey.mockResolvedValue({ apiKey: "workspace-key" });
  h.callAIProvider.mockResolvedValue("Generated inspection report text.");
  h.generateClientSummary.mockResolvedValue({
    ok: true,
    data: { summary: "Summary.", fellBack: false, attempts: 1 },
  });
  h.generateSynopsis.mockResolvedValue({ ok: true, data: "A short synopsis." });
  h.analyseTechReport.mockResolvedValue({
    ok: true,
    data: { analysis: { summary: "ok" } },
  });
  h.generateEnhanced.mockResolvedValue({
    ok: true,
    data: { enhancedReport: "Enhanced report text." },
  });
  h.generateDetailed.mockResolvedValue("Detailed report text.");
  h.llmReview.mockResolvedValue([]);
  h.forensicPdf.mockResolvedValue(new Uint8Array([1, 2, 3]));
  h.canCreateReport.mockResolvedValue({ allowed: true });
  h.deductCredits.mockResolvedValue(undefined);
  h.refundCredits.mockResolvedValue({ refunded: true });
  h.userUpdateMany.mockResolvedValue({ count: 1 });
});

// ---------------------------------------------------------------------------
// The table
// ---------------------------------------------------------------------------
describe.each(WRITER_ROUTES.map((route) => [route] as const))(
  "claim type guard: %s",
  (route) => {
    const row = ROWS[route];
    // weakness-check skips only its model pass and answers 200 (own tests below).
    const refusesWith422 = route !== "app/api/reports/[id]/weakness-check/route.ts";

    it("has a table row", () => {
      expect(
        row,
        `${route} is in WRITER_ROUTES but has no row in ROWS; add one`,
      ).toBeDefined();
    });

    if (!row) return;

    if (refusesWith422) {
      it("refuses a Biohazard report with 422 before any credit or model call", async () => {
        setReport("Biohazard", "BIOHAZARD");

        const res = await row.call();

        await expectRefused(res);
        expectNothingSpent(row);
        if (row.reached) expect(row.reached()).not.toHaveBeenCalled();
        const logs = refusalLogs();
        expect(logs).toHaveLength(1);
        expect(logs[0]).toMatchObject({
          event: "claim_type_writer_refused",
          route: row.logRoute,
          profile: "BIOHAZARD",
        });
      });
    }

    it("does not refuse the Water twin of the same request", async () => {
      setReport("Water", "WATER");

      const res = await row.call();

      expect(res.status).not.toBe(422);
      expect(res.status).toBeLessThan(400);
      expect(refusalLogs()).toHaveLength(0);
      // Positive control: the spies asserted "not called" above are reachable.
      if (row.models().length === 0) {
        expect(
          row.noModelReason,
          "a row with no model spy must say why",
        ).toBeTruthy();
      }
      for (const spy of row.models()) expect(spy).toHaveBeenCalled();
      if (row.waterTakesCredit) {
        for (const spy of row.credits()) expect(spy).toHaveBeenCalled();
      }
      if (row.reached) {
        expect(row.reached()).toHaveBeenCalled();
      } else {
        expect(res.headers.get("content-type")).toBe("application/pdf");
      }
    });

    if (row.readsInspection) {
      it.each([
        ["null", null],
        ["empty string", ""],
      ])(
        // Amendment 3 (Codex review round 1): an Inspection.claimType stamp
        // never decides the claim type. An assessment save stamps BIOHAZARD
        // on a sewage water job, so a report with no hazardType stays Water.
        "does not refuse on an inspection stamp alone when hazardType is %s",
        async (_label, hazardType) => {
          setReport(hazardType, "BIOHAZARD");

          const res = await row.call();

          expect(res.status).not.toBe(422);
          expect(refusalLogs()).toHaveLength(0);
        },
      );
    }
  },
);

// ---------------------------------------------------------------------------
// Special cases
// ---------------------------------------------------------------------------
describe("weakness-check skips only its model pass", () => {
  const call = ROWS["app/api/reports/[id]/weakness-check/route.ts"].call;

  it("answers 200 with deterministic findings and a note for a Biohazard report", async () => {
    setReport("Biohazard", "BIOHAZARD");

    const res = await call();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.llmReviewApplied).toBe(false);
    expect(typeof body.data.note).toBe("string");
    expect(body.data.note.length).toBeGreaterThan(0);
    expect(Array.isArray(body.data.findings)).toBe(true);
    expect(h.llmReview).not.toHaveBeenCalled();
    expect(h.resolveKey).not.toHaveBeenCalled();
    expect(refusalLogs()).toHaveLength(1);
    expect(refusalLogs()[0]).toMatchObject({
      route: "reports/[id]/weakness-check",
      profile: "BIOHAZARD",
    });
  });

  it("runs the model pass for the Water twin when the workspace key resolves", async () => {
    setReport("Water", "WATER");

    const res = await call();
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.data.llmReviewApplied).toBe(true);
    expect(h.resolveKey).toHaveBeenCalled();
    expect(h.llmReview).toHaveBeenCalledTimes(1);
    expect(refusalLogs()).toHaveLength(0);
  });
});

describe("create route (POST /api/reports) refuses from body.hazardType", () => {
  const call = ROWS["app/api/reports/route.ts"].call;

  it("refuses Biohazard before canCreateReport, credit, key, model and save", async () => {
    setReport("Biohazard");

    const res = await call();

    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.error.code).toBe("CLAIM_TYPE_WRITER_UNAVAILABLE");
    expect(body.error.message).toMatch(/New Report/);
    expect(h.canCreateReport).not.toHaveBeenCalled();
    expect(h.deductCredits).not.toHaveBeenCalled();
    expect(h.resolveKey).not.toHaveBeenCalled();
    expect(h.generateDetailed).not.toHaveBeenCalled();
    expect(h.reportCreate).not.toHaveBeenCalled();
    expect(refusalLogs()[0]).toMatchObject({
      route: "reports",
      profile: "BIOHAZARD",
    });
  });

  it("creates the Water twin, checking the limit, taking one credit and calling the model", async () => {
    setReport("Water");

    const res = await call();

    expect(res.status).toBeLessThan(400);
    expect(h.canCreateReport).toHaveBeenCalledTimes(1);
    expect(h.deductCredits).toHaveBeenCalledTimes(1);
    expect(h.generateDetailed).toHaveBeenCalledTimes(1);
    expect(h.reportCreate).toHaveBeenCalledTimes(1);
  });
});

describe("generate-enhanced refuses only an existing Biohazard report", () => {
  const withReportId = ROWS["app/api/reports/generate-enhanced/route.ts"].call;
  const withoutReportId = () =>
    postEnhanced(
      json("/api/reports/generate-enhanced", {
        technicianNotes: "Burst pipe in the laundry.",
      }),
    );

  it("refuses when the reportId names a Biohazard report", async () => {
    setReport("Biohazard", "BIOHAZARD");

    await expectRefused(await withReportId());

    expect(h.generateEnhanced).not.toHaveBeenCalled();
    expect(h.deductCredits).not.toHaveBeenCalled();
    expect(h.reportUpdate).not.toHaveBeenCalled();
  });

  it("returns 404 for a reportId that does not exist, before the model (Codex round 1)", async () => {
    h.reportFind.mockResolvedValue(null);

    const res = await withReportId();

    expect(res.status).toBe(404);
    expect(h.generateEnhanced).not.toHaveBeenCalled();
    expect(h.deductCredits).not.toHaveBeenCalled();
  });

  // Amendment 5 (Codex round 3): reportId is validated once at parse, so a
  // malformed id can never reach the model without the lookup and the guard.
  it.each([[" "], ["   "], [42], [{ id: "report-1" }], [true]])(
    "returns 400 for a malformed reportId %j, before the model and credit",
    async (reportId) => {
      setReport("Biohazard", "BIOHAZARD");

      const res = await postEnhanced(
        json("/api/reports/generate-enhanced", {
          reportId,
          technicianNotes: "Burst pipe in the laundry.",
        }),
      );

      expect(res.status).toBe(400);
      expect(h.generateEnhanced).not.toHaveBeenCalled();
      expect(h.deductCredits).not.toHaveBeenCalled();
      expect(h.reportUpdate).not.toHaveBeenCalled();
      expect(h.reportCreate).not.toHaveBeenCalled();
    },
  );

  it.each([[null], [""]])(
    "treats reportId %j as absent and creates a new report (positive control)",
    async (reportId) => {
      setReport("Water");

      const res = await postEnhanced(
        json("/api/reports/generate-enhanced", {
          reportId,
          technicianNotes: "Burst pipe in the laundry.",
        }),
      );

      expect(res.status).toBe(200);
      expect(h.reportFind).not.toHaveBeenCalled();
      expect(h.generateEnhanced).toHaveBeenCalledTimes(1);
      expect(h.reportCreate).toHaveBeenCalledTimes(1);
    },
  );

  it("does not look up or refuse anything when no reportId is supplied", async () => {
    // The stored report would be Biohazard, but a new report is always water
    // and nothing is read for it.
    setReport("Biohazard", "BIOHAZARD");

    const res = await withoutReportId();

    expect(res.status).toBe(200);
    expect(h.reportFind).not.toHaveBeenCalled();
    expect(refusalLogs()).toHaveLength(0);
    expect(h.generateEnhanced).toHaveBeenCalledTimes(1);
  });

  it("takes one credit for a new report (positive control for the spy)", async () => {
    setReport("Water");

    const res = await withoutReportId();

    expect(res.status).toBe(200);
    expect(h.canCreateReport).toHaveBeenCalledTimes(1);
    expect(h.deductCredits).toHaveBeenCalledTimes(1);
    expect(h.reportCreate).toHaveBeenCalledTimes(1);
  });
});
