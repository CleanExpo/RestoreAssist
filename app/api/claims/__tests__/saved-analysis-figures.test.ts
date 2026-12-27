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
  batches: [] as Record<string, unknown>[],
  files: [] as { id: string; name: string; mimeType: string }[],
  mayPrice: true,
}));

vi.mock("next-auth", () => ({
  getServerSession: async () => ({ user: { id: "user-1", role: "ADMIN" } }),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/auth/own-records", () =>
  import("@/lib/auth/__tests__/helpers/own-records-current-member"),
);
vi.mock("@/lib/auth/redact-money", async () => {
  const { redactMoney } = await vi.importActual<typeof import("@/lib/auth/redact-money")>(
    "@/lib/auth/redact-money",
  );
  return {
    redactMoney,
    canSeeMoney: async () => mocks.mayPrice,
    moneySafe: async (_session: unknown, body: unknown) =>
      mocks.mayPrice ? body : redactMoney(body),
  };
});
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
  listDriveItems: async () => ({ files: mocks.files }),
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
      create: async ({ data }: { data: Record<string, unknown> }) => {
        mocks.batches.push({ ...data });
        return batch;
      },
      update: async ({ data }: { data: Record<string, unknown> }) => {
        Object.assign(mocks.batches[0], data);
        return batch;
      },
      findFirst: async () => batch,
    },
    claimAnalysis: {
      upsert: async ({ create }: { create: Record<string, unknown> }) => {
        mocks.saved.push({ ...create, id: create.googleDriveFileId, missingElements: [] });
        return { id: create.googleDriveFileId };
      },
      count: async () => mocks.saved.length,
      findMany: async () => mocks.saved,
    },
    missingElement: {
      deleteMany: async () => ({ count: 0 }),
      createMany: async ({ data }: { data: Record<string, unknown>[] }) => {
        const row = mocks.saved.find((r) => r.id === data[0].analysisId)!;
        row.missingElements = data;
        return { count: data.length };
      },
      count: async () => mocks.elements.length,
      aggregate: async () => ({ _sum: { estimatedCost: 500, estimatedHours: 2 } }),
      findMany: async () => mocks.elements,
    },
    $transaction: async (run: (tx: unknown) => Promise<unknown>) => run(prisma),
  };
  return { prisma };
});

import { GET as analyses } from "../analyses/route";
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
  mocks.batches.length = 0;
  mocks.files = [{ id: "file-1", name: "job.pdf", mimeType: "application/pdf" }];
  mocks.mayPrice = true;
  mocks.performGapAnalysis.mockResolvedValue([measured]);
  mocks.performRevolutionaryGapAnalysis.mockResolvedValue(measured);
});

/** Run an analysis and return its answer, whichever way it was sent. */
async function analyse(stream: boolean) {
  const res = await analyseBatch(
    new NextRequest("http://localhost/api/claims/analyze-batch", {
      method: "POST",
      body: JSON.stringify({ folderId: "folder-1", folderName: " March jobs ", stream }),
      headers: { "Content-Type": "application/json" },
    }),
  );
  return JSON.parse((await res.text()).trim().split("\n").at(-1)!);
}

const issue = (over: Record<string, unknown>) => ({
  category: "Billing", elementName: "Air mover", description: "", severity: "HIGH",
  isBillable: true, estimatedCost: 100, ...over,
});

describe("saved claim analyses", () => {
  it.each([false, true])("shows the same answer after a reload (stream: %s)", async (stream) => {
    const full = {
      ...measured,
      estimatedMissingRevenue: 250,
      standardsReferenced: ["IICRC S500"],
      complianceGaps: ["No moisture map"],
      issues: [
        issue({}), issue({ isBillable: false, estimatedCost: 900 }),
        issue({ category: "OH&S", elementName: "Permit", isBillable: false, estimatedCost: 40 }),
      ],
    };
    mocks.performGapAnalysis.mockResolvedValue([full]);
    mocks.performRevolutionaryGapAnalysis.mockResolvedValue(full);

    const now = await analyse(stream);
    const later = await read();
    expect(later.summary).toEqual(now.summary);
    expect(later.results[0]).toMatchObject({
      standardsReferenced: ["IICRC S500"], complianceGaps: ["No moisture map"],
    });
    expect(later.results[0].issues.map((i: { category: string }) => i.category)).toEqual(["Billing", "Billing", "OH&S"]);
    // $900 that can't be billed is not money to recover.
    expect(now.summary.topIssues[0]).toMatchObject({ elementName: "Air mover", count: 2, totalCost: 100 });
    expect(mocks.saved[0].missingElements).toMatchObject([
      { category: "BILLING_ITEM" }, { category: "BILLING_ITEM" }, { category: "OH_S_POLICY" },
    ]);
    // 1 + 2 + ... + 9: every category, not four of them.
    expect(mocks.batches[0]).toMatchObject({ status: "COMPLETED", folderName: "March jobs", totalMissingElements: 45 });
  });

  it.each([false, true])("leaves a file it couldn't read out of the averages (stream: %s)", async (stream) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.files.push({ id: "file-2", name: "broken.pdf", mimeType: "application/pdf" });
    const zero = { completeness: 0, compliance: 0, standardization: 0, scopeAccuracy: 0, billingAccuracy: 0 };
    mocks.performGapAnalysis.mockResolvedValue([
      measured, { ...measured, fileId: "file-2", fileName: "broken.pdf", failed: true, scores: zero },
    ]);
    mocks.performRevolutionaryGapAnalysis.mockImplementation(async (file: { id: string }) => {
      if (file.id === "file-2") throw new Error("unreadable");
      return measured;
    });

    const now = await analyse(stream);
    const later = await read();
    for (const { summary } of [now, later]) {
      expect(summary).toMatchObject({ totalFiles: 2, failedFiles: 1, averageScores: measured.scores });
    }
    expect(later.results.map((r: { failed: boolean }) => r.failed)).toEqual([false, true]);
    expect(mocks.saved[1]).toMatchObject({ status: "FAILED", completenessScore: null });
    expect(mocks.batches[0]).toMatchObject({
      status: "PARTIAL", processedFiles: 1, failedFiles: 1, averageCompletenessScore: 80,
    });
  });

  it("keeps a real score of 0 as 0", async () => {
    mocks.performGapAnalysis.mockResolvedValue([
      { ...measured, scores: { completeness: 0, compliance: 0, standardization: 0, scopeAccuracy: 0, billingAccuracy: 0 } },
    ]);
    await analyse(false);
    expect(mocks.batches[0].status).toBe("COMPLETED");
    expect((await read()).summary.averageScores.scopeAccuracy).toBe(0);
  });

  it("lists past analyses without prices for a reader who may not see them", async () => {
    mocks.performGapAnalysis.mockResolvedValue([{ ...measured, estimatedMissingRevenue: 250, issues: [issue({})] }]);
    await analyse(false);
    const list = async () =>
      (await analyses(new NextRequest("http://localhost/api/claims/analyses"))).json();
    expect((await list()).analyses[0].estimatedMissingRevenue).toBe(250);
    mocks.mayPrice = false;
    const { analyses: rows, pagination } = await list();
    expect(rows[0].estimatedMissingRevenue).toBeNull();
    expect(JSON.stringify(rows)).not.toMatch(/estimatedCost\\?":\s*100/);
    expect(pagination.total).toBe(1);
  });

  it.each([false, true])("reads back every figure that was measured (stream: %s)", async (stream) => {
    await analyse(stream);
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
    expect(body.summary.scoredFiles).toMatchObject({ completeness: 2, scopeAccuracy: 1 });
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
