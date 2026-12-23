import { refuseUnavailableClaimWriter } from "@/lib/claims/writer-guard";
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { ownRecords } from "@/lib/auth/own-records";
import { applyRateLimit } from "@/lib/rate-limiter";
import {
  generateClientSummaryService,
  type ClientSummaryInput,
} from "@/lib/services/ai/generate-client-summary";
import { apiError, fromException } from "@/lib/api-errors";
import { canSeeMoney } from "@/lib/auth/redact-money";
import {
  resolveWorkspaceAiKey,
  NoWorkspaceKeyError,
  type WorkspaceAiKeySource,
} from "@/lib/ai/resolve-workspace-ai-key";
import { REPORT_AI_KEY_REQUIRED_BODY } from "@/lib/signup-pricing-honesty";
import { isEffectivePlanCurrent } from "@/lib/billing/subscription-gate";
import { hasTrialFullPlan } from "@/lib/billing/trial-full-plan";
import {
  getEffectiveSubscriptionForResource,
  resourceBillsToCaller,
} from "@/lib/organization-credits";

/**
 * RA-1461: POST /api/reports/[id]/client-summary
 *
 * Generates a ≤160-word plain-English, client-facing summary of a damage
 * report using Claude Haiku 4.5. Addresses the property owner as "you",
 * cites the relevant IICRC standard (e.g. "S500:7.2"), and ends with
 * "What this means for you:" followed by 1–2 sentences.
 *
 * Per-report rate limit: 1 call / 5 minutes (shared cache window).
 * Subscription-gated (rule 8) + atomic credit deduction (rule 9).
 * Cached in Report.clientSummaryCache, invalidated when scope changes.
 *
 * Query/body:
 *   - ?refresh=1 forces regeneration even within the 5-minute window.
 */

const CACHE_WINDOW_MS = 5 * 60 * 1000; // 5 minutes

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }
    const userId = session.user.id;
    const { id } = await params;

    // Rule 10 — rate-limit on session.user.id, not IP.
    // Per-endpoint cap protects against runaway loops; the per-report
    // 5-minute cache (below) is the ticket's stated "1 gen per job per 5 min".
    const rateLimited = await applyRateLimit(request, {
      windowMs: 60 * 1000,
      maxRequests: 10,
      prefix: "reports-client-summary",
      key: userId,
      failClosedOnUpstashError: true, // RA-6940 — fail closed on limiter-store outage
    });
    if (rateLimited) return rateLimited;

    // Ownership check + fetch the fields we'll summarise.
    const report = await prisma.report.findFirst({
      where: { id, ...(await ownRecords(userId)) },
      select: {
        id: true,
        propertyAddress: true,
        hazardType: true,
        waterCategory: true,
        waterClass: true,
        affectedArea: true,
        estimatedDryingTime: true,
        sourceOfWater: true,
        safetyHazards: true,
        biologicalMouldDetected: true,
        scopeOfWorksDocument: true,
        clientSummaryCache: true,
        clientSummaryCachedAt: true,
        createdAt: true,
        inspection: { select: { claimType: true } },
      },
    });

    if (!report) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Report not found",
        status: 404,
      });
    }

    // RA-8899: the client summary prompt is water-only.
    const claimWriterRefusal = refuseUnavailableClaimWriter(
      request,
      "reports/[id]/client-summary",
      { hazardType: report.hazardType, claimType: report.inspection?.claimType },
    );
    if (claimWriterRefusal) return claimWriterRefusal;

    // Rule 8 — subscription gate before any AI call.
    // RA-7893: the plan, and the balance a trial charge lands on
    // (effectiveSub.id), are those of the business the REPORT belongs to: the
    // owner of an invited technician's organisation, but never the owner of
    // an organisation the technician joined after creating the report. The
    // report must also bill to the caller (resourceBillsToCaller), the one
    // rule every logged-in charge on a resource uses.
    const effectiveSub = (await resourceBillsToCaller(userId, {
      userId,
      createdAt: report.createdAt,
    }))
      ? await getEffectiveSubscriptionForResource(userId, report.createdAt)
      : null;
    if (!isEffectivePlanCurrent(effectiveSub)) {
      return NextResponse.json(
        {
          error: "Active subscription required to generate client summaries",
          upgradeRequired: true,
        },
        { status: 402 },
      );
    }

    const url = new URL(request.url);
    const forceRefresh = url.searchParams.get("refresh") === "1";

    // 5-minute per-report cache. Satisfies the ticket's "1 generation per
    // job per 5 minutes" rule and avoids burning credits on every page load.
    // RA-8494: the scope of works is priced and the summary is free text, so a
    // technician's summary is written without it and never read from the
    // cache (a manager's cached summary may quote prices).
    const mayPrice = await canSeeMoney(session);
    if (
      mayPrice &&
      !forceRefresh &&
      report.clientSummaryCache &&
      report.clientSummaryCachedAt &&
      Date.now() - report.clientSummaryCachedAt.getTime() < CACHE_WINDOW_MS
    ) {
      return NextResponse.json({
        data: {
          summary: report.clientSummaryCache,
          cachedAt: report.clientSummaryCachedAt.toISOString(),
          cached: true,
        },
      });
    }

    // RA-6932 (P0) — resolve the workspace's own BYOK Anthropic key BEFORE any
    // credit deduction, so a keyless workspace gets a hard 402 without ever
    // being charged a credit. Never falls through to the platform key.
    let apiKey: string;
    let aiKeySource: WorkspaceAiKeySource;
    try {
      const resolved = await resolveWorkspaceAiKey(userId, "ANTHROPIC");
      apiKey = resolved.apiKey;
      aiKeySource = resolved.source;
    } catch (error) {
      if (error instanceof NoWorkspaceKeyError) {
        return apiError(request, {
          code: "PAYMENT_REQUIRED",
          message: REPORT_AI_KEY_REQUIRED_BODY,
          status: 402,
        });
      }
      throw error;
    }

    // Rule 9 — atomic credit deduction for TRIAL users.
    // ACTIVE/LIFETIME users are not charged per-summary (same pattern as
    // the rest of the AI endpoints in this repo).
    if (effectiveSub?.subscriptionStatus === "TRIAL") {
      const result = await prisma.user.updateMany({
        where: { id: effectiveSub.id, creditsRemaining: { gte: 1 } },
        data: {
          creditsRemaining: { decrement: 1 },
          totalCreditsUsed: { increment: 1 },
        },
      });
      // Trial full plan (founder ruling 30/11/2026): a current trial with no
      // credits left goes ahead uncharged on its own key; never on the
      // platform's key, and never once the trial has ended.
      if (
        result.count === 0 &&
        (!hasTrialFullPlan(effectiveSub) || aiKeySource === "platform")
      ) {
        return NextResponse.json(
          {
            error: "Insufficient credits. Upgrade your plan to continue.",
            upgradeRequired: true,
          },
          { status: 402 },
        );
      }
    }

    const input: ClientSummaryInput = {
      reportId: report.id,
      propertyAddress: report.propertyAddress,
      hazardType: report.hazardType,
      waterCategory: report.waterCategory,
      waterClass: report.waterClass,
      affectedArea: report.affectedArea,
      estimatedDryingTime: report.estimatedDryingTime,
      sourceOfWater: report.sourceOfWater,
      safetyHazards: report.safetyHazards,
      biologicalMouldDetected: report.biologicalMouldDetected,
      scopeOfWorks: mayPrice ? report.scopeOfWorksDocument : null,
    };

    const result = await generateClientSummaryService({ apiKey, input });

    if (!result.ok) {
      console.error("[reports/client-summary]", {
        reportId: report.id,
        userId,
        reason: result.reason,
        detail: result.detail,
      });
      const status =
        result.reason === "RATE_LIMITED"
          ? 429
          : result.reason === "MODEL_OVERLOADED"
            ? 503
            : 500;
      const headers: Record<string, string> =
        result.retryAfterMs != null
          ? { "Retry-After": String(Math.ceil(result.retryAfterMs / 1000)) }
          : {};
      return NextResponse.json(
        { error: result.reason },
        { status, headers },
      );
    }

    const summary = result.data;

    const now = new Date();
    // RA-8494: the cache is the priced summary; a technician's unpriced one
    // never replaces it. Their requests stay bounded by the per-user rate
    // limit above.
    if (mayPrice) {
      await prisma.report.update({
        where: { id: report.id },
        data: {
          clientSummaryCache: summary.summary,
          clientSummaryCachedAt: now,
        },
      });
    }

    return NextResponse.json({
      data: {
        summary: summary.summary,
        cachedAt: now.toISOString(),
        cached: false,
        fellBack: summary.fellBack,
        attempts: summary.attempts,
      },
    });
  } catch (error) {
    // Rule 7 — never expose error.message in 500 responses.
    return fromException(request, error, { stage: "client-summary" });
  }
}
