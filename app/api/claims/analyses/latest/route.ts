/**
 * API Route: Get Latest Claim Analysis (for dashboard default view)
 * Returns the most recent completed batch as results + summary in UI shape.
 */

import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { apiError, fromException } from "@/lib/api-errors";
import { moneySafe } from "@/lib/auth/redact-money";

const CATEGORY_TO_UI: Record<string, string> = {
  IICRC_COMPLIANCE: "iicrc",
  OH_S_POLICY: "ohs",
  WORKING_AT_HEIGHTS: "ohs",
  CONFINED_SPACES: "ohs",
  PPE_REQUIREMENTS: "ohs",
  BILLING_ITEM: "billing",
  DOCUMENTATION: "documentation",
  SCOPE_OF_WORKS: "scope of works",
  OTHER: "other",
};

function mapCategoryToUi(category: string): string {
  return CATEGORY_TO_UI[category] ?? category;
}

/**
 * What analyze-batch saves beside the columns. Analyses saved before scores and
 * missingElements were added lack them: those figures are unknown, not zero.
 */
type SavedAnalysis = {
  scores?: { scopeAccuracy?: number };
  missingElements?: {
    australianStandards?: number;
    whs?: number;
    scopeOfWorks?: number;
    equipment?: number;
    monitoring?: number;
  };
  reportStructure?: unknown;
  technicianPattern?: unknown;
};

function readSavedAnalysis(json: string | null): SavedAnalysis {
  if (!json) return {};
  try {
    return (JSON.parse(json) as SavedAnalysis | null) ?? {};
  } catch {
    return {};
  }
}

type MissingCounts = {
  iicrc: number;
  ohs: number;
  billing: number;
  documentation: number;
} & NonNullable<SavedAnalysis["missingElements"]>;

/** The total, or null when any analysis has no figure to add. */
function totalKnown(values: Array<number | undefined>): number | null {
  return values.reduce<number | null>(
    (sum, v) => (sum === null || v === undefined ? null : sum + v),
    0,
  );
}

/** The average over the analyses that have a figure, or null when none does. */
function averageKnown(values: Array<number | undefined>): number | null {
  const known = values.filter((v): v is number => v !== undefined);
  return known.length
    ? known.reduce((sum, v) => sum + v, 0) / known.length
    : null;
}

function buildSummaryFromResults(
  results: Array<{
    issues: Array<{
      elementName: string;
      estimatedCost?: number;
      category?: string;
      description?: string;
      severity?: string;
      isBillable?: boolean;
    }>;
    missingElements: MissingCounts;
    scores: {
      completeness: number;
      compliance: number;
      standardization: number;
      scopeAccuracy?: number;
      billingAccuracy?: number;
    };
    estimatedMissingRevenue?: number;
  }>,
) {
  const total = (key: keyof MissingCounts) =>
    totalKnown(results.map((r) => r.missingElements[key]));
  const totalMissingElements = {
    iicrc: total("iicrc"),
    australianStandards: total("australianStandards"),
    ohs: total("ohs"),
    whs: total("whs"),
    scopeOfWorks: total("scopeOfWorks"),
    billing: total("billing"),
    documentation: total("documentation"),
    equipment: total("equipment"),
    monitoring: total("monitoring"),
  };
  const totalIssues = results.reduce(
    (sum, r) => sum + (r.issues?.length ?? 0),
    0,
  );
  const n = results.length;
  return {
    totalFiles: n,
    totalIssues,
    totalMissingElements,
    averageScores: {
      completeness: n
        ? results.reduce((s, r) => s + (r.scores?.completeness ?? 0), 0) / n
        : 0,
      compliance: n
        ? results.reduce((s, r) => s + (r.scores?.compliance ?? 0), 0) / n
        : 0,
      standardization: n
        ? results.reduce((s, r) => s + (r.scores?.standardization ?? 0), 0) / n
        : 0,
      scopeAccuracy: averageKnown(results.map((r) => r.scores?.scopeAccuracy)),
      billingAccuracy: n
        ? results.reduce((s, r) => s + (r.scores?.billingAccuracy ?? 0), 0) / n
        : 0,
    },
    totalEstimatedMissingRevenue: results.reduce(
      (s, r) => s + (r.estimatedMissingRevenue ?? 0),
      0,
    ),
    topIssues: results
      .flatMap((r) => r.issues ?? [])
      .reduce((acc: any[], issue: any) => {
        const existing = acc.find(
          (i: any) => i.elementName === issue.elementName,
        );
        if (existing) {
          existing.count++;
          existing.totalCost += issue.estimatedCost || 0;
        } else {
          acc.push({ ...issue, count: 1, totalCost: issue.estimatedCost || 0 });
        }
        return acc;
      }, [])
      .sort((a: any, b: any) => b.count - a.count)
      .slice(0, 20),
  };
}

export async function GET(request: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }

    const batch = await prisma.claimAnalysisBatch.findFirst({
      where: {
        userId: session.user.id,
        status: { in: ["COMPLETED", "PARTIAL"] },
      },
      orderBy: { completedAt: "desc" },
    });

    if (!batch) {
      return NextResponse.json({ results: [], summary: null, batch: null });
    }

    const analyses = await prisma.claimAnalysis.findMany({
      where: { batchId: batch.id },
      include: {
        missingElements: { orderBy: { severity: "desc" } },
      },
      orderBy: { createdAt: "asc" },
      take: 200,
    });

    const results = analyses.map((a) => {
      const issues = (a.missingElements || []).map((me) => ({
        category: mapCategoryToUi(me.category),
        elementName: me.elementName || "Unknown",
        description: me.description ?? "",
        severity: me.severity as "CRITICAL" | "HIGH" | "MEDIUM" | "LOW",
        standardReference: me.standardReference ?? undefined,
        isBillable: me.isBillable ?? false,
        estimatedCost: me.estimatedCost ?? undefined,
        estimatedHours: me.estimatedHours ?? undefined,
        suggestedLineItem: me.suggestedLineItem ?? undefined,
      }));
      const saved = readSavedAnalysis(a.fullAnalysisData);
      const missingElements = {
        iicrc: a.missingIICRCElements ?? 0,
        australianStandards: saved.missingElements?.australianStandards,
        ohs: a.missingOHSElements ?? 0,
        whs: saved.missingElements?.whs,
        scopeOfWorks: saved.missingElements?.scopeOfWorks,
        billing: a.missingBillingItems ?? 0,
        documentation: a.missingDocumentation ?? 0,
        equipment: saved.missingElements?.equipment,
        monitoring: saved.missingElements?.monitoring,
      };
      const scores = {
        completeness: a.completenessScore ?? 0,
        compliance: a.complianceScore ?? 0,
        standardization: a.standardizationScore ?? 0,
        scopeAccuracy: saved.scores?.scopeAccuracy,
        billingAccuracy: a.billingAccuracyScore ?? 0,
      };
      return {
        fileName: a.fileName,
        fileId: a.googleDriveFileId,
        issues,
        missingElements,
        scores,
        estimatedMissingRevenue: a.estimatedMissingRevenue ?? undefined,
        standardsReferenced: undefined as string[] | undefined,
        complianceGaps: undefined as string[] | undefined,
        reportStructure: saved.reportStructure,
        technicianPattern: saved.technicianPattern,
      };
    });

    const summary = buildSummaryFromResults(results);

    return NextResponse.json(await moneySafe(session, {
      batch: {
        id: batch.id,
        folderId: batch.folderId,
        folderName: batch.folderName,
        status: batch.status,
        totalFiles: batch.totalFiles,
        processedFiles: batch.processedFiles,
        failedFiles: batch.failedFiles,
      },
      results,
      summary,
    }));
  } catch (err) {
    return fromException(request, err, { stage: "load" });
  }
}
