/**
 * RA-1208: AI-generated "what changed this period" narrative for /dashboard/analytics.
 *
 * GET /api/analytics/narrative with the page's filters (see report-period.ts); refresh=1 writes it again
 *
 * Reuses the same period-over-period deltas that power `/api/analytics/insights`
 * (reports, revenue, hazard mix, client movers) and asks Claude Haiku for a
 * plain-English summary in Australian English.
 *
 * Cache: in-memory Map keyed by the reader and the figures described, 1-hour TTL.
 * A DB-backed cache was considered but deferred — narratives are cheap to regenerate
 * (~1-2k input tokens on Haiku ≈ A$0.002) and an in-memory Map keeps the PR surgical.
 * Cold starts will miss the cache but users will still see a response within ~2s.
 */
import { createHash } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import {
  resolveWorkspaceAiKey,
  NoWorkspaceKeyError,
} from "@/lib/ai/resolve-workspace-ai-key";
import { applyRateLimit } from "@/lib/rate-limiter";
import { generateAnalyticsNarrative } from "@/lib/services/ai/analytics-narrative";
import { apiError, fromException } from "@/lib/api-errors";
import { hasActiveSubscription } from "@/lib/billing/subscription-gate";
import { assertMoneyViewer } from "@/lib/auth/redact-money";
import {
  cents,
  shownPercent,
  clientNamer,
  hazardName,
  periodLabel,
  reportPeriod,
  reportRevenue,
} from "@/lib/analytics/report-period";
import { everyRow, askedFilters, readAsOf, TargetRefused, targetReports } from "@/lib/analytics/report-query";

const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour
/** Summaries kept at once. Past this the oldest goes, whoever it was for. */
const MOST_KEPT = 500;

interface CacheEntry {
  narrative: string;
  generatedAt: string;
  expiresAt: number;
}

// Module-level in-memory cache. Per-serverless-instance; acceptable for a
// 1-hour narrative that users re-render on filter change.
const narrativeCache = new Map<string, CacheEntry>();

// Summaries being written now. Each is paid for by the business, so a second
// tab asking for the same one waits for it instead of asking for another.
const beingWritten = new Map<string, ReturnType<typeof writeNarrative>>();

/** Writes one summary and keeps it. */
async function writeNarrative(
  cacheKey: string,
  request: Parameters<typeof generateAnalyticsNarrative>[0],
) {
  const result = await generateAnalyticsNarrative(request);
  const generatedAt = new Date().toISOString();
  if (result.ok) {
    // Put back at the end, as the newest.
    narrativeCache.delete(cacheKey);
    const oldest = narrativeCache.keys().next();
    if (narrativeCache.size >= MOST_KEPT && !oldest.done) narrativeCache.delete(oldest.value);
    narrativeCache.set(cacheKey, {
      narrative: result.data.narrative,
      generatedAt,
      expiresAt: Date.now() + CACHE_TTL_MS,
    });
  }
  return { result, generatedAt };
}

interface PeriodAggregates {
  reportCount: number;
  revenue: number;
  hazardCounts: Map<string, number>;
  clientRevenue: Map<string, number>;
  suburbCounts: Map<string, number>;
  insurerCounts: Map<string, number>;
}

function aggregate(
  reports: Array<{
    hazardType: string | null;
    clientName: string | null;
    propertyPostcode: string | null;
    insurerName: string | null;
    totalCost: number | null;
    estimates: { totalIncGST: number | null }[];
    clientId: string | null;
    client: { name: string | null; company: string | null } | null;
  }>,
  clientOf: ReturnType<typeof clientNamer>,
): PeriodAggregates {
  const agg: PeriodAggregates = {
    reportCount: reports.length,
    revenue: 0,
    hazardCounts: new Map(),
    clientRevenue: new Map(),
    suburbCounts: new Map(),
    insurerCounts: new Map(),
  };

  for (const r of reports) {
    const rev = reportRevenue(r);
    agg.revenue += rev;

    const hazard = hazardName(r.hazardType);
    agg.hazardCounts.set(hazard, (agg.hazardCounts.get(hazard) || 0) + 1);

    const client = clientOf(r);
    agg.clientRevenue.set(client, (agg.clientRevenue.get(client) || 0) + rev);

    if (r.propertyPostcode) {
      agg.suburbCounts.set(
        r.propertyPostcode,
        (agg.suburbCounts.get(r.propertyPostcode) || 0) + 1,
      );
    }
    if (r.insurerName) {
      agg.insurerCounts.set(
        r.insurerName,
        (agg.insurerCounts.get(r.insurerName) || 0) + 1,
      );
    }
  }
  return agg;
}

function topDeltas(
  current: Map<string, number>,
  previous: Map<string, number>,
  limit = 3,
): Array<{ key: string; current: number; previous: number; delta: number }> {
  const keys = new Set([...current.keys(), ...previous.keys()]);
  return Array.from(keys)
    .map((key) => {
      const c = current.get(key) || 0;
      const p = previous.get(key) || 0;
      return { key, current: cents(c), previous: cents(p), delta: cents(c - p) };
    })
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))
    .slice(0, limit);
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
    // RA-8494: the narrative is built from revenue and cached per caller;
    // prices only for a caller who may see money (never a technician).
    const priceGate = await assertMoneyViewer(session);
    if (!priceGate.ok) {
      return apiError(request, {
        code: priceGate.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN",
        message: priceGate.reason,
        status: priceGate.status,
      });
    }
    const userId = session.user.id;

    // CLAUDE.md rule 10: rate-limit key by userId
    const rateLimited = await applyRateLimit(request, {
      maxRequests: 30,
      prefix: "analytics-narrative",
      key: userId,
      failClosedOnUpstashError: true, // RA-6940 — fail closed on limiter-store outage
    });
    if (rateLimited) return rateLimited;

    const { searchParams } = new URL(request.url);
    // `period` is the older name, and giving both would ask for two. A year isn't a listed range, so it is refused
    // below rather than answered with 30 days.
    const older = searchParams.get("period");
    if (older !== null && searchParams.has("dateRange")) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Give dateRange or period, not both",
        status: 400,
      });
    }
    const dateRange =
      searchParams.get("dateRange") ||
      (older === "month" ? "30days" : older === "quarter" ? "90days" : older) ||
      "30days";
    const from = searchParams.get("from");
    const to = searchParams.get("to");
    const compareTo = searchParams.get("compareTo") || "previous";

    const timeZone = searchParams.get("timeZone");
    const period = reportPeriod({ dateRange, from, to, timeZone });
    const filters = askedFilters(searchParams, ["period", "compareTo", "refresh"]);
    if (!period || !filters) {
      return apiError(request, {
        code: "VALIDATION",
        message: filters
          ? "Choose a listed date range, or a start date on or before the end date"
          : "Choose a listed status, and give each filter once, with a value",
        status: 400,
      });
    }
    if (compareTo !== "previous") {
      return apiError(request, {
        code: "VALIDATION",
        message: "only compareTo=previous is supported",
        status: 400,
      });
    }

    // CLAUDE.md rule 8: subscription gate before AI call,
    // and before one written earlier is handed back
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { subscriptionStatus: true },
    });
    if (!user) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "User not found",
        status: 404,
      });
    }
    if (!(await hasActiveSubscription(userId))) {
      return apiError(request, {
        code: "PAYMENT_REQUIRED",
        message: "Active subscription required",
        status: 402,
      });
    }

    const reportSelect = {
      id: true,
      hazardType: true,
      clientId: true,
      clientName: true,
      propertyPostcode: true,
      insurerName: true,
      totalCost: true,
      estimates: {
        take: 1,
        orderBy: { createdAt: "desc" as const },
        select: { totalIncGST: true },
      },
      client: { select: { name: true, company: true } },
    } as const;

    const member = searchParams.get("userId");
    const own = targetReports(userId, member);
    const reportsBetween = (createdAt: { gte: Date; lte?: Date; lt?: Date }) =>
      everyRow(own, filters.hazardType, (page, db, where) =>
        db.report.findMany({
          where: {
            ...where,
            createdAt,
            ...filters.status,
          },
          ...page,
          select: reportSelect,
        }),
      );
    const {
      read: [currentReports, previousReports],
      asOf,
    } = await readAsOf(own, () =>
      Promise.all([
        reportsBetween({ gte: period.start, lte: period.end }),
        reportsBetween({ gte: period.previousStart, lt: period.start }),
      ]),
    );

    const clientOf = clientNamer([...currentReports, ...previousReports]);
    const current = aggregate(currentReports, clientOf);
    const previous = aggregate(previousReports, clientOf);

    const label = periodLabel(dateRange, period);
    const deltas = {
      period: label,
      reports: {
        current: current.reportCount,
        previous: previous.reportCount,
        changePct: shownPercent(current.reportCount, previous.reportCount),
      },
      revenue: {
        current: cents(current.revenue),
        previous: cents(previous.revenue),
        changePct: shownPercent(current.revenue, previous.revenue),
      },
      topHazardMovers: topDeltas(current.hazardCounts, previous.hazardCounts),
      topClientMovers: topDeltas(current.clientRevenue, previous.clientRevenue),
      topSuburbMovers: topDeltas(current.suburbCounts, previous.suburbCounts),
      topInsurerMovers: topDeltas(
        current.insurerCounts,
        previous.insurerCounts,
      ),
    };

    // A summary is kept for as long as the figures it was written from are the
    // figures there are. Any change to them asks for a new one.
    const cacheKey = createHash("sha256")
      .update(JSON.stringify([userId, member || userId, deltas]))
      .digest("hex");
    for (const [key, entry] of narrativeCache) {
      if (entry.expiresAt <= Date.now()) narrativeCache.delete(key);
    }
    const cached = narrativeCache.get(cacheKey);
    if (cached && searchParams.get("refresh") !== "1") {
      return NextResponse.json({
        asOf,
        narrative: cached.narrative,
        generatedAt: cached.generatedAt,
        cacheHit: true,
      });
    }

    // RA-6963 (BYOK, P1) — resolve the workspace's own Anthropic key; never the
    // platform ANTHROPIC_API_KEY. On no key, return 402 (chatbot sibling
    // pattern). The flat `{ error }` envelope is retained here (not apiError's
    // nested shape) because AINarrativeCard reads `body.error` as a string.
    let anthropicApiKey: string;
    try {
      anthropicApiKey = (await resolveWorkspaceAiKey(userId, "ANTHROPIC")).apiKey;
    } catch (err) {
      if (err instanceof NoWorkspaceKeyError) {
        // RA-8908: the code lets the card, which loads by itself, stay quiet.
        return NextResponse.json(
          { error: err.message, code: "AI_KEY_REQUIRED" },
          { status: 402 },
        );
      }
      throw err;
    }

    if (currentReports.length === 0 && previousReports.length === 0) {
      return NextResponse.json({
        asOf,
        narrative:
          "No reports in the selected period yet. Generate your first report to see trends.",
        generatedAt: new Date().toISOString(),
        cacheHit: false,
      });
    }

    // One may have been written while the key was being looked up.
    const since = narrativeCache.get(cacheKey);
    if (since && since !== cached) {
      return NextResponse.json({
        asOf,
        narrative: since.narrative,
        generatedAt: since.generatedAt,
        cacheHit: true,
      });
    }

    let writing = beingWritten.get(cacheKey);
    if (!writing) {
      writing = writeNarrative(cacheKey, {
        apiKey: anthropicApiKey,
        input: { period: label, deltas },
      }).finally(() => beingWritten.delete(cacheKey));
      beingWritten.set(cacheKey, writing);
    }
    const { result, generatedAt } = await writing;

    if (!result.ok) {
      // RA-1548 — this upstream-AI translation block is intentionally left on
      // raw NextResponse: the 429/503 branches carry Retry-After headers that
      // apiError() cannot emit, and 424/502 have no clean code in the envelope
      // map. Kept cohesive rather than half-migrated.
      console.error("[analytics/narrative]", {
        userId,
        reason: result.reason,
        detail: result.detail,
      });
      if (result.reason === "RATE_LIMITED") {
        return NextResponse.json(
          { error: "Rate limited by AI provider" },
          {
            status: 429,
            headers: {
              "Retry-After": Math.ceil(
                (result.retryAfterMs ?? 30000) / 1000,
              ).toString(),
            },
          },
        );
      }
      if (result.reason === "MODEL_OVERLOADED") {
        return NextResponse.json(
          { error: "AI provider overloaded" },
          {
            status: 503,
            headers: {
              "Retry-After": Math.ceil(
                (result.retryAfterMs ?? 10000) / 1000,
              ).toString(),
            },
          },
        );
      }
      if (result.reason === "PARSE_FAILED") {
        return NextResponse.json(
          { error: "Unable to parse AI response" },
          { status: 502 },
        );
      }
      return NextResponse.json(
        { error: "Internal server error" },
        { status: 500 },
      );
    }

    return NextResponse.json({
      asOf,
      narrative: result.data.narrative,
      generatedAt,
      cacheHit: false,
    });
  } catch (error) {
    // CLAUDE.md rule 7: do not leak error.message (fromException emits a
    // generic message; detail goes to reportError only).
    if (error instanceof TargetRefused) return apiError(request, error.target);
    return fromException(request, error, { stage: "narrative" });
  }
}
