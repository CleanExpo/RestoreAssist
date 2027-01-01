/**
 * API Route: Get Latest Claim Analysis (for dashboard default view)
 * Returns the most recent completed batch as results + summary in UI shape.
 */

import { ownRecords } from "@/lib/auth/own-records";
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { apiError, fromException } from "@/lib/api-errors";
import { moneySafe } from "@/lib/auth/redact-money";
import { summariseClaims } from "@/lib/claims/analysis-summary";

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
  standardsReferenced?: string[];
  complianceGaps?: string[];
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
        ...(await ownRecords(session.user.id)),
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
        // The analysis's own wording; the stored category is a shorter list.
        category: me.elementType || me.category,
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
        billingAccuracy: a.billingAccuracyScore ?? undefined,
      };
      return {
        fileName: a.fileName,
        fileId: a.googleDriveFileId,
        failed: a.status === "FAILED",
        issues,
        missingElements,
        scores,
        estimatedMissingRevenue: a.estimatedMissingRevenue ?? undefined,
        standardsReferenced: saved.standardsReferenced,
        complianceGaps: saved.complianceGaps,
        reportStructure: saved.reportStructure,
        technicianPattern: saved.technicianPattern,
      };
    });

    const summary = summariseClaims(results);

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
