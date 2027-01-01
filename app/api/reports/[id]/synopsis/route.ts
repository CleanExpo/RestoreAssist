import { refuseUnavailableClaimWriter } from "@/lib/claims/writer-guard";
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { ownRecords } from "@/lib/auth/own-records";
import { applyRateLimit } from "@/lib/rate-limiter";
import { getLatestAIIntegration } from "@/lib/ai-provider";
import { generateReportSynopsis } from "@/lib/services/ai/report-synopsis";
import { apiError, fromException } from "@/lib/api-errors";
import {
  resolveWorkspaceAiKey,
  NoWorkspaceKeyError,
} from "@/lib/ai/resolve-workspace-ai-key";
import { hasActiveSubscription } from "@/lib/billing/subscription-gate";
import { canSeeMoney } from "@/lib/auth/redact-money";

/**
 * RA-1192: POST /api/reports/[id]/synopsis
 *
 * Generates an AI one-line synopsis (<= 20 words, Australian English) for a
 * single report row on /dashboard/reports. Uses Claude Haiku for cost, persists
 * to Report.aiSynopsis and caches for 24 hours to bound per-user spend.
 */

const CACHE_WINDOW_MS = 24 * 60 * 60 * 1000; // 24h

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
    // RA-8494: the stored synopsis may quote the job total, so a caller who may
    // not see money never gets the cached text, and theirs is written without
    // the total and never stored over the shared one.
    const mayPrice = await canSeeMoney(session);

    // CLAUDE.md rule 10 — rate-limit on session.user.id, not IP.
    const rateLimited = await applyRateLimit(request, {
      windowMs: 60 * 1000,
      maxRequests: 20,
      prefix: "reports-synopsis",
      key: userId,
      failClosedOnUpstashError: true, // RA-6940 — fail closed on limiter-store outage
    });
    if (rateLimited) return rateLimited;

    // CLAUDE.md rule 8 — subscription gate before any AI call.
    // RA-7893: an invited technician uses the business owner's plan.
    if (!(await hasActiveSubscription(userId))) {
      return NextResponse.json(
        {
          error: "Active subscription required to generate AI summaries",
          upgradeRequired: true,
        },
        { status: 402 },
      );
    }

    // Ownership check + fetch the fields we'll summarise.
    const report = await prisma.report.findFirst({
      where: { id, ...(await ownRecords(userId)) },
      select: {
        id: true,
        clientName: true,
        propertyAddress: true,
        waterCategory: true,
        waterClass: true,
        affectedArea: true,
        estimatedDryingTime: true,
        totalCost: true,
        hazardType: true,
        aiSynopsis: true,
        aiSynopsisAt: true,
        estimates: {
          take: 1,
          orderBy: { createdAt: "desc" },
          select: { totalIncGST: true },
        },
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

    // RA-8899: the synopsis prompt is water-only.
    const claimWriterRefusal = refuseUnavailableClaimWriter(
      request,
      "reports/[id]/synopsis",
      { hazardType: report.hazardType, claimType: report.inspection?.claimType },
    );
    if (claimWriterRefusal) return claimWriterRefusal;

    // Idempotent cache: return the existing synopsis if it's < 24h old.
    if (
      mayPrice &&
      report.aiSynopsis &&
      report.aiSynopsisAt &&
      Date.now() - report.aiSynopsisAt.getTime() < CACHE_WINDOW_MS
    ) {
      return NextResponse.json({
        data: {
          aiSynopsis: report.aiSynopsis,
          aiSynopsisAt: report.aiSynopsisAt.toISOString(),
          cached: true,
        },
      });
    }

    // RA-6921 (P0) — resolve an API key. Prefer the new workspace BYOK key;
    // fall back to a legacy Settings -> Integrations Anthropic key for users
    // who configured BYOK before the workspace model existed. Never falls
    // through to the platform ANTHROPIC_API_KEY env var — that was the
    // platform-spend leak this ticket closes. If neither exists, return a
    // helpful 400 per ticket spec.
    let apiKey: string | null = null;
    try {
      apiKey = (await resolveWorkspaceAiKey(userId, "ANTHROPIC")).apiKey;
    } catch (err) {
      if (!(err instanceof NoWorkspaceKeyError)) throw err;
      const legacyIntegration = await getLatestAIIntegration(userId);
      if (legacyIntegration?.provider === "anthropic") {
        apiKey = legacyIntegration.apiKey;
      }
    }
    if (!apiKey) {
      // RA-6941 — standardise the no-key case to 402 KEY_MISSING to match the
      // sibling AI routes (vision/extract-reading, ai/auto-classify-photo)
      // instead of the old bespoke 400. Raw {error:"KEY_MISSING"} envelope
      // parallels the !result.ok block below.
      console.error("[reports/synopsis]", {
        userId,
        reason: "KEY_MISSING",
        detail: "No workspace or legacy Anthropic key configured",
      });
      return NextResponse.json({ error: "KEY_MISSING" }, { status: 402 });
    }

    const totalCost =
      report.estimates?.[0]?.totalIncGST ?? report.totalCost ?? null;

    const result = await generateReportSynopsis({
      apiKey,
      facts: {
        waterCategory: report.waterCategory,
        waterClass: report.waterClass,
        hazardType: report.hazardType,
        affectedArea: report.affectedArea,
        estimatedDryingTime: report.estimatedDryingTime,
        totalCost: mayPrice && totalCost != null ? Number(totalCost) : null,
        propertyAddress: report.propertyAddress,
      },
    });

    if (!result.ok) {
      console.error("[reports/synopsis]", {
        reportId: report.id,
        userId,
        reason: result.reason,
        detail: result.detail,
      });
      // RA-6941 — KEY_INVALID (provider 401, rotated/revoked BYOK key) must
      // surface as a 4xx pointing the user at Settings -> AI Providers, not
      // fall through to the generic 500 below.
      const status =
        result.reason === "RATE_LIMITED"
          ? 429
          : result.reason === "MODEL_OVERLOADED"
            ? 503
            : result.reason === "KEY_INVALID"
              ? 402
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

    const synopsis = result.data;

    const now = new Date();
    if (mayPrice) {
      await prisma.report.update({
        where: { id: report.id },
        data: { aiSynopsis: synopsis, aiSynopsisAt: now },
      });
    }

    return NextResponse.json({
      data: {
        aiSynopsis: synopsis,
        aiSynopsisAt: now.toISOString(),
        cached: false,
      },
    });
  } catch (error) {
    return fromException(request, error, { stage: "report-synopsis" });
  }
}
