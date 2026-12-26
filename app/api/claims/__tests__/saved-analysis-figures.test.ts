/**
 * Figures an analysis measures must survive being saved and read back, and a
 * figure an older analysis never saved must read as unknown, not zero.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  performGapAnalysis: vi.fn(),
  performRevolutionaryGapAnalysis: vi.fn(),
  saved: [] as Record<string, unknown>[],
  elements: [] as Record<string, unknown>[],
}));

vi.mock("next-auth", () => ({
  getServerSession: async () => ({ user: { id: "user-1", role: "ADMIN" } }),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/auth/own-records", () =>
  import("@/lib/auth/__tests__/helpers/own-records-current-member"),
);
vi.mock("@/lib/auth/redact-money", () => ({
  canSeeMoney: async () => true,
  moneySafe: async (_session: unknown, body: unknown) => body,
}));
vi.mock("@/lib/admin-auth", () => ({
  verifyAdminFromDb: async () => ({ user: { id: "user-1", role: "ADMIN", organizationId: null } }),
  verifyPlatformSupportOperator: async () => ({
    user: { id: "user-1", role: "ADMIN", organizationId: null },
  }),
}));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: async () => null }));
vi.mock("@/lib/ai-provider", () => ({ getIntegrationsForUser: async () => [{ apiKey: "test" }] }));
vi.mock("@/lib/standards-retrieval", () => ({
  retrieveRelevantStandards: async () => [],
  buildStandardsContextPrompt: () => "",
}));
vi.mock("@/lib/google-drive", () => ({
  listDriveItems: async () => ({
    files: [{ id: "file-1", name: "job.pdf", mimeType: "application/pdf" }],
  }),
  downloadDriveFile: async () => ({ buffer: Buffer.from("pdf") }),
}));
vi.mock("@/lib/gap-analysis", () => ({ performGapAnalysis: mocks.performGapAnalysis }));
vi.mock("@/lib/revolutionary-gap-analysis", () => ({
  performRevolutionaryGapAnalysis: mocks.performRevolutionaryGapAnalysis,
}));
vi.mock("@/lib/prisma", () => {
  const batch = { id: "batch-1", status: "COMPLETED", totalFiles: 1 };
  const prisma = {
    user: { findUnique: async () => ({ subscriptionStatus: "ACTIVE" }) },
    claimAnalysisBatch: {
      create: async () => batch,
      update: async () => batch,
      findFirst: async () => batch,
    },
    claimAnalysis: {
      upsert: async ({ create }: { create: Record<string, unknown> }) => {
        mocks.saved.push({ ...create, missingElements: [] });
        return { id: "analysis-1" };
      },
      findMany: async () => mocks.saved,
    },
    missingElement: {
      deleteMany: async () => ({ count: 0 }),
      createMany: async () => ({ count: 0 }),
      count: async () => mocks.elements.length,
      aggregate: async () => ({ _sum: { estimatedCost: 500, estimatedHours: 2 } }),
      findMany: async () => mocks.elements,
    },
    $transaction: async (run: (tx: unknown) => Promise<unknown>) => run(prisma),
  };
  return { prisma };
});

import { GET as latest } from "../analyses/latest/route";
import { GET as missingElements } from "../missing-elements/route";
import { POST as analyseBatch } from "../analyze-batch/route";

const measured = {
  fileName: "job.pdf",
  fileId: "file-1",
  issues: [],
  missingElements: {
    iicrc: 1, australianStandards: 2, ohs: 3, whs: 4, scopeOfWorks: 5,
    billing: 6, documentation: 7, equipment: 8, monitoring: 9,
  },
  scores: {
    completeness: 80, compliance: 70, standardization: 60, scopeAccuracy: 75, billingAccuracy: 50,
  },
};

const read = async () =>
  (await latest(new NextRequest("http://localhost/api/claims/analyses/latest"))).json();

beforeEach(() => {
  mocks.saved.length = 0;
  mocks.elements.length = 0;
  mocks.performGapAnalysis.mockResolvedValue([measured]);
  mocks.performRevolutionaryGapAnalysis.mockResolvedValue(measured);
});

describe("saved claim analyses", () => {
  it.each([false, true])("reads back every figure that was measured (stream: %s)", async (stream) => {
    const res = await analyseBatch(
      new NextRequest("http://localhost/api/claims/analyze-batch", {
        method: "POST",
        body: JSON.stringify({ folderId: "folder-1", stream }),
        headers: { "Content-Type": "application/json" },
      }),
    );
    await res.text();
    expect(mocks.saved).toHaveLength(1);

    const body = await read();
    expect(body.results[0].missingElements).toEqual(measured.missingElements);
    expect(body.results[0].scores).toEqual(measured.scores);
    expect(body.summary.totalMissingElements).toEqual(measured.missingElements);
    expect(body.summary.averageScores).toEqual(measured.scores);
  });

  const row = (fileName: string, fullAnalysisData: string | null) => ({
    fileName, googleDriveFileId: fileName, missingElements: [], fullAnalysisData,
    completenessScore: 80, complianceScore: 70, standardizationScore: 60, billingAccuracyScore: 50,
    missingIICRCElements: 1, missingOHSElements: 3, missingBillingItems: 6, missingDocumentation: 7,
  });

  it("reports a figure an older analysis never saved as unknown, not zero", async () => {
    mocks.saved.push(row("old.pdf", JSON.stringify({ issues: [] })));
    const body = await read();
    expect(body.results[0].scores).not.toHaveProperty("scopeAccuracy");
    expect(body.results[0].missingElements).toEqual({ iicrc: 1, ohs: 3, billing: 6, documentation: 7 });
    expect(body.summary.averageScores.scopeAccuracy).toBeNull();
    expect(body.summary.totalMissingElements).toMatchObject({ whs: null, equipment: null, iicrc: 1 });
  });

  it("doesn't let an older analysis drag the average down", async () => {
    mocks.saved.push(
      row("old.pdf", null),
      row("new.pdf", JSON.stringify({ scores: measured.scores, missingElements: measured.missingElements })),
    );
    const body = await read();
    expect(body.summary.averageScores.scopeAccuracy).toBe(75);
    // One analysis has no WHS count, so there is no true total to show.
    expect(body.summary.totalMissingElements.whs).toBeNull();
  });
});

describe("top billable missing items", () => {
  const element = (isBillable: boolean, estimatedCost: number) => ({
    analysisId: `a-${estimatedCost}`, category: "BILLING_ITEM", elementName: "Air mover",
    elementType: "Billing", severity: "HIGH", isBillable, estimatedCost, estimatedHours: 1,
    description: null, analysis: { fileName: "job.pdf", technicianName: null },
  });
  const billable = element(true, 500);
  const included = element(false, 90);

  it.each([
    ["billable row newest", [billable, included]],
    ["billable row oldest", [included, billable]],
  ])("lists the billable rows and only their cost, with the %s", async (_name, rows) => {
    mocks.elements.push(...rows);
    const body = await (
      await missingElements(new NextRequest("http://localhost/api/claims/missing-elements"))
    ).json();
    expect(body.topBillable).toEqual([
      expect.objectContaining({ elementName: "Air mover", count: 1, totalEstimatedCost: 500, isBillable: true }),
    ]);
    expect(body.topMissing).toEqual([expect.objectContaining({ count: 2, isBillable: true })]);
  });
});
