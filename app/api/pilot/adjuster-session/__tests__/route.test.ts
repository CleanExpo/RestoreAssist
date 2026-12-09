/**
 * RA-1131: Route tests for POST /api/pilot/adjuster-session
 *
 * Mocks: next-auth, prisma, rate-limiter, report-limits, adjuster-agent.
 * No real DB or AI calls.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

// ── Mocks ─────────────────────────────────────────────────────────────────────

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: vi.fn() },
    inspection: { findUnique: vi.fn() },
    userInvite: { findFirst: vi.fn() },
  },
}));
vi.mock("@/lib/rate-limiter", () => ({
  applyRateLimit: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/lib/report-limits", () => ({
  deductCreditsAndTrackUsage: vi.fn(),
  refundCreditsAndTrackUsage: vi.fn(),
}));
vi.mock("@/lib/ai/adjuster-agent", () => ({ runAdjusterAgent: vi.fn() }));
vi.mock("@/lib/auth/assert-tenancy", () => ({
  assertInspectionTenancy: vi.fn(),
}));

import { getServerSession } from "next-auth";
import { prisma } from "@/lib/prisma";
import { applyRateLimit } from "@/lib/rate-limiter";
import {
  deductCreditsAndTrackUsage,
  refundCreditsAndTrackUsage,
} from "@/lib/report-limits";
import { runAdjusterAgent } from "@/lib/ai/adjuster-agent";
import { assertInspectionTenancy } from "@/lib/auth/assert-tenancy";
import { POST } from "../route";

const mockSession = getServerSession as ReturnType<typeof vi.fn>;
const mockFindUnique = prisma.user.findUnique as ReturnType<typeof vi.fn>;
const mockInspectionFindUnique = prisma.inspection.findUnique as ReturnType<
  typeof vi.fn
>;
const mockInviteFindFirst = prisma.userInvite.findFirst as ReturnType<
  typeof vi.fn
>;
const mockRateLimit = applyRateLimit as ReturnType<typeof vi.fn>;
const mockDeductCredits = deductCreditsAndTrackUsage as ReturnType<
  typeof vi.fn
>;
const mockRefundCredits = refundCreditsAndTrackUsage as ReturnType<
  typeof vi.fn
>;
const mockRunAgent = runAdjusterAgent as ReturnType<typeof vi.fn>;
const mockAssertInspectionTenancy = assertInspectionTenancy as ReturnType<
  typeof vi.fn
>;

function makeRequest(body: object, origin: string | null = "http://localhost") {
  const headers: Record<string, string> = { "Content-Type": "application/json", host: "localhost" };
  if (origin) headers.origin = origin;
  return new NextRequest("http://localhost/api/pilot/adjuster-session", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

const sampleRecommendation = {
  recommendation: "approve",
  findings: [],
  clauseCompliance: [],
  anomalies: [],
  costReasonableness: "within-range",
  suggestedQuestions: [],
  inspectionId: "insp-001",
  generatedAt: "2026-04-17T00:00:00.000Z",
};

beforeEach(() => {
  vi.clearAllMocks();
  // RA-7893: the gate reads the user row more than once; persistent values
  // need a reset between tests.
  mockFindUnique.mockReset();
  mockRateLimit.mockResolvedValue(null);
  mockDeductCredits.mockResolvedValue({ charged: true });
  mockRefundCredits.mockResolvedValue({ refunded: true });
  mockRunAgent.mockResolvedValue(sampleRecommendation);
  mockInspectionFindUnique.mockResolvedValue({
    createdAt: new Date("2026-06-01T00:00:00Z"),
  });
  mockInviteFindFirst.mockResolvedValue(null);
  // Owns-the-inspection by default; individual tests override to simulate
  // a cross-tenant inspectionId.
  mockAssertInspectionTenancy.mockImplementation(
    async (session: { user: { id: string } }) => ({
      ok: true,
      data: { id: "insp-001", userId: session.user.id, workspaceId: null },
    }),
  );
});

describe("POST /api/pilot/adjuster-session", () => {
  it("rejects missing Origin before auth or credit work", async () => {
    const res = await POST(makeRequest({ inspectionId: "insp-001" }, null));
    expect(res.status).toBe(403);
    expect(mockSession).not.toHaveBeenCalled();
    expect(mockDeductCredits).not.toHaveBeenCalled();
    expect(mockRunAgent).not.toHaveBeenCalled();
  });

  it("rejects hostile Origin before auth or credit work", async () => {
    const res = await POST(makeRequest({ inspectionId: "insp-001" }, "http://evil.test"));
    expect(res.status).toBe(403);
    expect(mockSession).not.toHaveBeenCalled();
    expect(mockDeductCredits).not.toHaveBeenCalled();
    expect(mockRunAgent).not.toHaveBeenCalled();
  });

  it("happy path — returns recommendation", async () => {
    mockSession.mockResolvedValueOnce({ user: { id: "user-1" } });
    mockFindUnique.mockResolvedValue({
      id: "user-1",
      subscriptionStatus: "ACTIVE",
    });

    const res = await POST(makeRequest({ inspectionId: "insp-001" }));
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.data.recommendation).toBe("approve");
    expect(mockRunAgent).toHaveBeenCalledWith("insp-001");
    expect(mockAssertInspectionTenancy).toHaveBeenCalledWith(
      { user: { id: "user-1" } },
      "insp-001",
    );
    // Success path: the credit is consumed exactly once and never refunded.
    expect(mockDeductCredits).toHaveBeenCalledTimes(1);
    expect(mockRefundCredits).not.toHaveBeenCalled();
  });

  it("cross-tenant inspectionId (RA-6961) — tenancy denied → 404, mutates nothing", async () => {
    mockSession.mockResolvedValueOnce({ user: { id: "user-9" } });
    mockFindUnique.mockResolvedValue({
      id: "user-9",
      subscriptionStatus: "ACTIVE",
    });
    mockAssertInspectionTenancy.mockResolvedValueOnce({
      ok: false,
      status: 404,
      reason: "Inspection not found",
    });

    const res = await POST(
      makeRequest({ inspectionId: "insp-belongs-to-another-tenant" }),
    );
    const json = await res.json();

    expect(res.status).toBe(404);
    expect(json.error).toBe("Inspection not found");
    // The tenancy gate must run BEFORE the credit deduction and the agent
    // call — neither side effect may fire for a foreign inspectionId.
    expect(mockDeductCredits).not.toHaveBeenCalled();
    expect(mockRunAgent).not.toHaveBeenCalled();
  });

  it("unauthorized — no session", async () => {
    mockSession.mockResolvedValueOnce(null);

    const res = await POST(makeRequest({ inspectionId: "insp-001" }));

    expect(res.status).toBe(401);
    const json = await res.json();
    expect(json.error.message).toBe("Unauthorized");
  });

  it("canceled subscription → 402", async () => {
    mockSession.mockResolvedValueOnce({ user: { id: "user-2" } });
    mockFindUnique.mockResolvedValue({
      id: "user-2",
      subscriptionStatus: "CANCELED",
    });

    const res = await POST(makeRequest({ inspectionId: "insp-001" }));

    expect(res.status).toBe(402);
    const json = await res.json();
    expect(json.error.message).toMatch(/subscription/i);
  });

  it("no credits remaining → 402", async () => {
    mockSession.mockResolvedValueOnce({ user: { id: "user-3" } });
    mockFindUnique.mockResolvedValue({
      id: "user-3",
      subscriptionStatus: "TRIAL",
      trialEndsAt: new Date("2099-01-01"),
    });
    mockDeductCredits.mockRejectedValueOnce(new Error("INSUFFICIENT_CREDITS"));

    const res = await POST(makeRequest({ inspectionId: "insp-001" }));

    expect(res.status).toBe(402);
    const json = await res.json();
    expect(json.error.message).toMatch(/credits/i);
  });

  it("RA-6981: a deduct 'not found' error is NOT mislabelled 404 'Inspection not found'", async () => {
    mockSession.mockResolvedValueOnce({ user: { id: "user-11" } });
    mockFindUnique.mockResolvedValue({
      id: "user-11",
      subscriptionStatus: "ACTIVE",
    });
    // deductCreditsAndTrackUsage can throw "Admin user not found" — a generic
    // internal failure that must map to 500, not a misleading 404 about the
    // inspection. The outer catch now narrows to `startsWith("Inspection not
    // found")`, which this message does not match.
    mockDeductCredits.mockRejectedValueOnce(new Error("Admin user not found"));

    const res = await POST(makeRequest({ inspectionId: "insp-001" }));
    const json = await res.json();

    expect(res.status).toBe(500);
    expect(json.error.message).toBe("Internal server error");
    expect(JSON.stringify(json)).not.toContain("Inspection not found");
    // A pre-agent deduct failure never reaches the agent nor the refund path.
    expect(mockRunAgent).not.toHaveBeenCalled();
    expect(mockRefundCredits).not.toHaveBeenCalled();
  });

  it("missing inspectionId → 400", async () => {
    mockSession.mockResolvedValueOnce({ user: { id: "user-4" } });
    mockFindUnique.mockResolvedValue({
      id: "user-4",
      subscriptionStatus: "ACTIVE",
    });

    const res = await POST(makeRequest({}));

    expect(res.status).toBe(400);
    const json = await res.json();
    expect(json.error.message).toMatch(/inspectionId/i);
  });

  it("inspection not found → 404", async () => {
    mockSession.mockResolvedValueOnce({ user: { id: "user-5" } });
    mockFindUnique.mockResolvedValue({
      id: "user-5",
      subscriptionStatus: "ACTIVE",
    });
    mockRunAgent.mockRejectedValueOnce(
      new Error("Inspection not found: insp-999"),
    );

    const res = await POST(makeRequest({ inspectionId: "insp-999" }));

    expect(res.status).toBe(404);
    // RA-6968 — a post-deduct agent failure must refund the charge (net-zero),
    // so the user is never billed for a report they never received.
    expect(mockDeductCredits).toHaveBeenCalledTimes(1);
    expect(mockRefundCredits).toHaveBeenCalledTimes(1);
    expect(mockRefundCredits).toHaveBeenCalledWith("user-5", { charged: true });
  });

  it("LIFETIME subscription → allowed through gate", async () => {
    mockSession.mockResolvedValueOnce({ user: { id: "user-6" } });
    mockFindUnique.mockResolvedValue({
      id: "user-6",
      // RA-7893: "LIFETIME" is not a SubscriptionStatus enum member; a real
      // lifetime buyer carries lifetimeAccess=true with a CANCELED/null status.
      subscriptionStatus: "CANCELED",
      lifetimeAccess: true,
    });

    const res = await POST(makeRequest({ inspectionId: "insp-001" }));

    expect(res.status).toBe(200);
  });

  it("rate limited → returns rate limit response", async () => {
    mockSession.mockResolvedValueOnce({ user: { id: "user-7" } });
    const rateLimitResponse = new Response(
      JSON.stringify({ error: "Rate limit exceeded" }),
      { status: 429 },
    );
    mockRateLimit.mockResolvedValueOnce(rateLimitResponse);

    const res = await POST(makeRequest({ inspectionId: "insp-001" }));

    expect(res.status).toBe(429);
  });

  it("AI agent throws unexpected error → 500, no error.message exposed", async () => {
    mockSession.mockResolvedValueOnce({ user: { id: "user-8" } });
    mockFindUnique.mockResolvedValue({
      id: "user-8",
      subscriptionStatus: "ACTIVE",
    });
    mockRunAgent.mockRejectedValueOnce(new Error("Internal AI failure detail"));

    const res = await POST(makeRequest({ inspectionId: "insp-001" }));
    const json = await res.json();

    expect(res.status).toBe(500);
    expect(json.error.message).toBe("Internal server error");
    expect(JSON.stringify(json)).not.toContain("Internal AI failure detail");
    // RA-6968 — even on an unexpected 500 the deducted credit is refunded, so
    // a transient agent failure can't silently burn a paying user's quota.
    expect(mockDeductCredits).toHaveBeenCalledTimes(1);
    expect(mockRefundCredits).toHaveBeenCalledTimes(1);
    expect(mockRefundCredits).toHaveBeenCalledWith("user-8", { charged: true });
  });

  it("agent failure refund is best-effort — a failed refund does not change the surfaced error", async () => {
    mockSession.mockResolvedValueOnce({ user: { id: "user-10" } });
    mockFindUnique.mockResolvedValue({
      id: "user-10",
      subscriptionStatus: "ACTIVE",
    });
    mockRunAgent.mockRejectedValueOnce(new Error("Adjuster agent 404"));
    // Even if the refund could not fully complete, the route must still return
    // the original failure (never mask it, never crash).
    mockRefundCredits.mockResolvedValueOnce({ refunded: false });

    const res = await POST(makeRequest({ inspectionId: "insp-001" }));

    expect(res.status).toBe(500);
    expect(mockRefundCredits).toHaveBeenCalledTimes(1);
    expect(mockRefundCredits).toHaveBeenCalledWith("user-10", { charged: true });
  });
});

describe("POST /api/pilot/adjuster-session — RA-7893 moved technician", () => {
  it("does not charge org B's owner for an inspection the technician created in org A before moving", async () => {
    // user-1 created insp-001 on 1 June in org A, then accepted an invite
    // into org B on 1 July. owner-b has a current trial.
    const rows: Record<string, Record<string, unknown>> = {
      "user-1": {
        id: "user-1",
        role: "USER",
        organizationId: "org-b",
        organization: { ownerId: "owner-b" },
        email: "user-1@example.com",
        subscriptionStatus: null,
      },
      "owner-b": {
        id: "owner-b",
        role: "ADMIN",
        organizationId: "org-b",
        organization: { ownerId: "owner-b" },
        subscriptionStatus: "TRIAL",
        trialEndsAt: new Date("2099-01-01"),
        creditsRemaining: 5,
      },
    };
    mockSession.mockResolvedValueOnce({ user: { id: "user-1" } });
    mockFindUnique.mockImplementation(
      async ({ where }: { where: { id: string } }) => rows[where.id] ?? null,
    );
    mockInviteFindFirst.mockResolvedValue({
      usedAt: new Date("2026-07-01T00:00:00Z"),
    });

    const res = await POST(makeRequest({ inspectionId: "insp-001" }));

    expect(mockDeductCredits).not.toHaveBeenCalled();
    expect(mockRunAgent).not.toHaveBeenCalled();
    expect(res.status).toBe(402);
  });
});

describe("POST /api/pilot/adjuster-session — RA-7893 colleague acting on a moved technician's job", () => {
  // tech-a joined org B on 1 July. owner-b (ADMIN of org B) passes the
  // tenancy check on tech-a's inspections because tech-a is in org B now.
  const rows: Record<string, Record<string, unknown>> = {
    "tech-a": {
      id: "tech-a",
      role: "USER",
      organizationId: "org-b",
      organization: { ownerId: "owner-b" },
      email: "tech-a@example.com",
      subscriptionStatus: null,
    },
    "owner-b": {
      id: "owner-b",
      role: "ADMIN",
      organizationId: "org-b",
      organization: { ownerId: "owner-b" },
      subscriptionStatus: "ACTIVE",
    },
  };

  beforeEach(() => {
    mockFindUnique.mockImplementation(
      async ({ where }: { where: { id: string } }) => rows[where.id] ?? null,
    );
    mockInviteFindFirst.mockResolvedValue({
      usedAt: new Date("2026-07-01T00:00:00Z"),
    });
    mockAssertInspectionTenancy.mockResolvedValue({
      ok: true,
      data: { id: "insp-a", userId: "tech-a", workspaceId: null },
    });
  });

  it("does not charge owner-b for an inspection tech-a created in org A before joining org B", async () => {
    mockSession.mockResolvedValueOnce({ user: { id: "owner-b" } });
    mockInspectionFindUnique.mockResolvedValue({
      createdAt: new Date("2026-06-01T00:00:00Z"),
    });

    const res = await POST(makeRequest({ inspectionId: "insp-a" }));

    expect(mockDeductCredits).not.toHaveBeenCalled();
    expect(mockRunAgent).not.toHaveBeenCalled();
    expect(res.status).toBe(402);
  });

  it("charges owner-b once for a job tech-a created after joining org B", async () => {
    mockSession.mockResolvedValueOnce({ user: { id: "owner-b" } });
    mockInspectionFindUnique.mockResolvedValue({
      createdAt: new Date("2026-07-02T00:00:00Z"),
    });

    const res = await POST(makeRequest({ inspectionId: "insp-a" }));

    expect(res.status).toBe(200);
    expect(mockDeductCredits).toHaveBeenCalledTimes(1);
    // The adjuster runs on the platform's own model, so the charge says so
    // (a trial at zero credits is still refused here).
    expect(mockDeductCredits).toHaveBeenCalledWith("owner-b", undefined, {
      aiKeySource: "platform",
    });
  });
});

