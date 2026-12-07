/**
 * RA-8675 — the assessment generate route never sends a price to a technician.
 *
 * RA-8494 set the rule: a technician (role USER inside a business) never
 * receives a price, even on a job they created. The PDF twin of this route
 * was gated; this JSON route was missed, so POST, GET and the pilot replay
 * answer all carried the priced estimate.
 *
 * The oracle does not depend on a field name. Every money value in the
 * fixtures is the sentinel 7319.37, and a technician's body must not contain
 * "7319" anywhere. Each refusal is paired with a positive control (ADMIN,
 * MANAGER, solo account still receive the estimate), so a route that strips
 * everybody cannot pass.
 *
 * This suite runs the REAL money rule (lib/auth/redact-money.ts) against
 * mocked user rows. It must not use the shared test double.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const M = 7319.37; // every money value in the fixtures
const SENTINEL = "7319";
const ORG = "org_1";

type UserRow = {
  role: "USER" | "MANAGER" | "ADMIN";
  organizationId: string | null;
  organizationLeftAt: Date | null;
  organizationLeftId: string | null;
  organization: { ownerId: string } | null;
};
const member = (role: UserRow["role"]): UserRow => ({
  role,
  organizationId: ORG,
  organizationLeftAt: null,
  organizationLeftId: null,
  organization: { ownerId: "boss" },
});
const USERS: Record<string, UserRow> = {
  // A technician who created the job: passes the record-reach check.
  tech: member("USER"),
  manager: member("MANAGER"),
  boss: member("ADMIN"),
  // A solo account with no business: its own owner.
  solo: {
    role: "USER",
    organizationId: null,
    organizationLeftAt: null,
    organizationLeftId: null,
    organization: null,
  },
};

const h = vi.hoisted(() => ({
  getServerSession: vi.fn(),
  generateAssessment: vi.fn(),
  claimPilotGeneration: vi.fn(),
  finalizePilotGeneration: vi.fn(),
  userFindUnique: vi.fn(),
  generationFindFirst: vi.fn(),
}));

vi.mock("next-auth", () => ({
  getServerSession: (...a: unknown[]) => h.getServerSession(...a),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/csrf", () => ({ validateCsrf: () => null }));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: async () => null }));
vi.mock("@/lib/billing/subscription-gate", () => ({
  requireActiveSubscription: async () => null,
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: (...a: unknown[]) => h.userFindUnique(...a) },
    assessmentGeneration: {
      findFirst: (...a: unknown[]) => h.generationFindFirst(...a),
    },
  },
}));
// Record reach is not the subject: the caller created the job, so the real
// check passes for every caller here (that is the hole RA-8494 describes).
vi.mock("@/lib/auth/assert-tenancy", () => ({
  assertInspectionTenancy: async () => ({
    ok: true,
    data: { id: "i1", userId: "tech", workspaceId: "ws1" },
  }),
  // RA-8734: the GET opens the job with the organisation read reach.
  assertInspectionReadable: async () => ({
    ok: true,
    data: { id: "i1", userId: "tech", workspaceId: "ws1" },
  }),
}));
vi.mock("@/lib/assessments/generate", () => ({
  generateAssessment: (...a: unknown[]) => h.generateAssessment(...a),
}));
vi.mock("@/lib/assessments/registry", () => ({
  isRegisteredDomain: (s: string) => s === "WATER",
  listDomainKeys: () => ["WATER"],
}));
vi.mock("@/lib/workspace/provider-connections", () => ({
  getWorkspaceForUser: async () => ({ id: "ws1" }),
}));
vi.mock("@/lib/pilot-tester/budget-contract", () => ({
  currentPilotReservation: async () => ({ id: "reservation-1" }),
  requirePilotWorkspace: async () => ({ id: "ws1" }),
  claimPilotGeneration: (...a: unknown[]) => h.claimPilotGeneration(...a),
  finalizePilotGeneration: (...a: unknown[]) => h.finalizePilotGeneration(...a),
  markPilotGenerationUnresolved: async () => undefined,
  withPilotWorkspaceProviderAuthority: (
    _u: string,
    _w: string,
    operation: () => unknown,
  ) => operation(),
  PilotContractError: class PilotContractError extends Error {},
}));
vi.mock("@/lib/ai/task-policy", () => ({
  requireAiTaskPolicy: () => ({ maxEstimatedCostUsd: 0.05 }),
}));

import { GET, POST } from "../route";

const URL = "http://localhost/api/inspections/i1/assessments/WATER/generate";
const params = Promise.resolve({ id: "i1", type: "WATER" });

function estimateLine() {
  return {
    description: "Dehumidifier hire",
    category: "equipment",
    quantity: 3,
    unit: "day",
    rate: M,
    lineTotalExGst: M,
    gstAmount: M,
    lineTotalIncGst: M,
    pricingStatus: "priced",
  };
}
function totals() {
  return {
    subtotalExGst: M,
    gstTotal: M,
    totalIncGst: M,
    gstRate: 0.1,
    currency: "AUD",
    status: "complete",
  };
}
/** What generateAssessment returns: report, scope, priced estimate, citations. */
function generated() {
  return {
    report: {
      sections: [
        {
          heading: "Findings",
          body: "Category 2 water loss in the laundry.",
          citations: [{ standard: "S500", section: "10.4.3" }],
        },
      ],
    },
    scope: {
      items: [
        {
          description: "Install dehumidifier",
          quantity: 2,
          unit: "units",
          iicrcRef: "S500 12.3",
        },
      ],
    },
    estimate: { lines: [estimateLine()], totals: totals() },
    citations: [{ standard: "S500", section: "10.4.3" }],
    meta: {
      domain: "WATER",
      generatedAt: "2026-11-28T00:00:00.000Z",
      modelUsed: null,
      latencyMs: 5,
      costEstimateUsd: 0.01,
      workspaceId: "ws1",
    },
  };
}
/** The stored AssessmentGeneration row, as GET reads it. */
function storedRow(estimateLines: unknown = [estimateLine()]) {
  const g = generated();
  return {
    id: "gen1",
    inspectionId: "i1",
    assessmentType: "WATER",
    reportSections: g.report.sections,
    scopeItems: g.scope.items,
    estimateLines,
    citations: g.citations,
    modelUsed: null,
    latencyMs: 5,
    costEstimateUsd: 0.01,
    workspaceId: "ws1",
    generatedAt: new Date("2026-11-28T00:00:00Z"),
    generatedById: "tech",
    // The exact earlier POST answer (pilot receipts hash it).
    pilotArtefactPayload: { assessmentGenerationId: "gen1", ...g },
    pilotBudgetReservationId: null,
  };
}

function post(headers: Record<string, string> = {}) {
  return POST(
    new NextRequest(URL, {
      method: "POST",
      body: "{}",
      headers: { "content-type": "application/json", ...headers },
    }),
    { params },
  );
}
const get = () => GET(new NextRequest(URL), { params });
const PILOT = {
  "x-pilot-tester-run-id": "run-abcdef",
  "idempotency-key": "generation-key-123",
};

function as(who: keyof typeof USERS) {
  h.getServerSession.mockResolvedValue({ user: { id: who } });
}

beforeEach(() => {
  vi.clearAllMocks();
  h.userFindUnique.mockImplementation(
    async (args: { where: { id: string } }) => USERS[args.where.id] ?? null,
  );
  h.generateAssessment.mockResolvedValue({
    ok: true,
    persistedId: "gen1",
    result: generated(),
  });
  h.generationFindFirst.mockResolvedValue(storedRow());
  h.claimPilotGeneration.mockResolvedValue({
    kind: "claim",
    receiptId: "receipt-1",
    authorisedMaxCostUsd: 0.05,
  });
});

describe("RA-8675: a technician gets no price from the generate route", () => {
  it("positive control on the fixtures: the sentinel is in what the route is handed", () => {
    expect(JSON.stringify(generated())).toContain(SENTINEL);
    expect(JSON.stringify(storedRow())).toContain(SENTINEL);
  });

  it("POST: no money value, and the report, scope and citations are kept", async () => {
    as("tech");
    const res = await post();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(JSON.stringify(body)).not.toContain(SENTINEL);
    expect(body.assessmentGenerationId).toBe("gen1");
    expect(body.report.sections[0].heading).toBe("Findings");
    expect(body.report.sections[0].body).toContain("Category 2");
    expect(body.scope.items[0].description).toBe("Install dehumidifier");
    expect(body.scope.items[0].quantity).toBe(2);
    expect(body.citations).toHaveLength(1);
    expect(body.meta.domain).toBe("WATER");
  });

  it("GET: no money value in the stored row, its estimate lines or the stored earlier answer", async () => {
    as("tech");
    const res = await get();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(JSON.stringify(body)).not.toContain(SENTINEL);
    expect(body.id).toBe("gen1");
    expect(body.reportSections[0].heading).toBe("Findings");
    expect(body.scopeItems[0].description).toBe("Install dehumidifier");
    expect(body.citations).toHaveLength(1);
    // The line stays, so the work is still listed; only its prices go.
    expect(body.estimateLines[0].description).toBe("Dehumidifier hire");
    expect(body.estimateLines[0].quantity).toBe(3);
    expect(body.estimateLines[0].lineTotalIncGst).toBeNull();
    expect(body.pilotArtefactPayload.report.sections[0].heading).toBe("Findings");
  });

  it("GET: an older row that stored lines and totals together loses gstTotal too", async () => {
    as("tech");
    h.generationFindFirst.mockResolvedValue(
      storedRow({ lines: [estimateLine()], totals: totals() }),
    );
    const body = await (await get()).json();
    expect(JSON.stringify(body)).not.toContain(SENTINEL);
    expect(body.estimateLines.totals.gstTotal).toBeNull();
    expect(body.estimateLines.totals.currency).toBe("AUD");
  });

  it("GET: a rate written into a stored line's pricing note does not reach a technician", async () => {
    // lib/scope-fire writes the contractor's own figure into this sentence
    // when the rate is out of range, so the text is money as much as `rate` is.
    const pricingNote = `Your fireTechnicianRate of $${M} is outside the national price range. Update it in your price list.`;
    h.generationFindFirst.mockResolvedValue(
      storedRow([
        { ...estimateLine(), pricingStatus: "rate_out_of_range", pricingNote },
      ]),
    );

    as("tech");
    const body = await (await get()).json();
    expect(JSON.stringify(body)).not.toContain(SENTINEL);
    expect(body.estimateLines[0].pricingStatus).toBe("rate_out_of_range");
    expect(body.estimateLines[0].description).toBe("Dehumidifier hire");

    as("manager");
    const read = await (await get()).json();
    expect(read.estimateLines[0].pricingNote).toBe(pricingNote);
  });

  it("pilot replay: the stored earlier answer is stripped on the way out", async () => {
    as("tech");
    h.claimPilotGeneration.mockResolvedValue({
      kind: "replay",
      response: { assessmentGenerationId: "gen1", ...generated() },
    });
    const res = await post(PILOT);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(JSON.stringify(body)).not.toContain(SENTINEL);
    expect(body.report.sections[0].heading).toBe("Findings");
    expect(h.generateAssessment).not.toHaveBeenCalled();
  });

  it("pilot: the receipt stores the full answer, so its hash is unchanged; only the reply is stripped", async () => {
    as("tech");
    const res = await post(PILOT);
    expect(res.status).toBe(200);
    expect(JSON.stringify(await res.json())).not.toContain(SENTINEL);
    expect(h.finalizePilotGeneration).toHaveBeenCalledTimes(1);
    const stored = h.finalizePilotGeneration.mock.calls[0][0].response;
    expect(stored.estimate.totals.totalIncGst).toBe(M);
  });

  it.each(["manager", "boss", "solo"] as const)(
    "%s still receives the full estimate from POST, GET and a pilot replay",
    async (who) => {
      as(who);
      const posted = await (await post()).json();
      expect(posted.estimate.lines[0].rate).toBe(M);
      expect(posted.estimate.lines[0].lineTotalIncGst).toBe(M);
      expect(posted.estimate.totals.gstTotal).toBe(M);
      expect(posted.estimate.totals.totalIncGst).toBe(M);

      const read = await (await get()).json();
      expect(read.estimateLines[0].rate).toBe(M);
      expect(read.pilotArtefactPayload.estimate.totals.totalIncGst).toBe(M);

      h.claimPilotGeneration.mockResolvedValue({
        kind: "replay",
        response: { assessmentGenerationId: "gen1", ...generated() },
      });
      const replayed = await (await post(PILOT)).json();
      expect(replayed.estimate.totals.totalIncGst).toBe(M);
    },
  );

  it("fails closed: a caller with no user row gets no price", async () => {
    as("tech");
    h.userFindUnique.mockResolvedValue(null);
    expect(JSON.stringify(await (await post()).json())).not.toContain(SENTINEL);
    expect(JSON.stringify(await (await get()).json())).not.toContain(SENTINEL);
  });
});
