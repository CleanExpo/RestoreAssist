import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { WEBHOOK_MAX_RETRIES } from "@/lib/jobs/webhook-reclaim";
import { apiError } from "@/lib/api-errors";
import {
  isOAuthLiveProbeEnabled,
  probeOAuthIntegrations,
} from "@/lib/integrations/oauth-live-probe";

const MAX_INTEGRATIONS_FOR_HEALTH = 100;
const MAX_SYNC_LOGS_FOR_HEALTH = 1_000;

/**
 * GET /api/integrations/health - Health check for integration systems
 *
 * Checks:
 * - All integrations have valid tokens
 * - No integrations stuck in ERROR state > 24 hours
 * - Webhook queue is processing
 * - No excessive failures
 */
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

    const checks: any[] = [];
    let overallStatus: "healthy" | "degraded" | "unhealthy" = "healthy";

    // Check 1: Active integrations have valid tokens
    const integrations = await prisma.integration.findMany({
      where: {
        userId: session.user.id,
        status: "CONNECTED",
      },
      select: {
        provider: true,
        tokenExpiresAt: true,
      },
      orderBy: { updatedAt: "desc" },
      take: MAX_INTEGRATIONS_FOR_HEALTH,
    });

    const expiredTokens = integrations.filter(
      (i) => i.tokenExpiresAt && i.tokenExpiresAt < new Date(),
    );

    const tokenCheckStatus =
      integrations.length === 0
        ? "unverified"
        : expiredTokens.length === 0
          ? "pass"
          : "fail";

    checks.push({
      name: "Token Validity",
      status: tokenCheckStatus,
      message:
        integrations.length === 0
          ? "Unverified — no integrations connected for this user"
          : expiredTokens.length === 0
            ? `All ${integrations.length} integrations have valid tokens`
            : `${expiredTokens.length} integration(s) have expired tokens`,
      details:
        integrations.length === 0
          ? { connected: 0 }
          : expiredTokens.map((i) => ({
              provider: i.provider,
              expiredAt: i.tokenExpiresAt,
            })),
    });

    if (expiredTokens.length > 0) {
      overallStatus = "degraded";
    }

    const connectedForProbe = await prisma.integration.findMany({
      where: {
        userId: session.user.id,
        status: "CONNECTED",
      },
      select: { id: true, provider: true },
      take: 8,
    });

    if (!isOAuthLiveProbeEnabled()) {
      checks.push({
        name: "OAuth Live Reachability",
        status: "unverified",
        message:
          "Live probe disabled (INTEGRATIONS_OAUTH_PROBE=0)",
        details: { disabled: true },
      });
    } else if (connectedForProbe.length === 0) {
      checks.push({
        name: "OAuth Live Reachability",
        status: "unverified",
        message: "Unverified — no connected OAuth integrations to probe",
        details: { connected: 0 },
      });
    } else {
      const probeResults = await probeOAuthIntegrations(connectedForProbe);
      const failed = probeResults.filter((p) => !p.ok);
      checks.push({
        name: "OAuth Live Reachability",
        status:
          probeResults.length === 0
            ? "unverified"
            : failed.length === 0
              ? "pass"
              : "fail",
        message:
          probeResults.length === 0
            ? "No OAuth providers to probe"
            : failed.length === 0
              ? `All ${probeResults.length} probed integration(s) reachable`
              : `${failed.length} of ${probeResults.length} probe(s) failed upstream`,
        details: probeResults,
      });
      if (failed.length > 0 && overallStatus === "healthy") {
        overallStatus = "degraded";
      }
    }

    // Check 2: No integrations stuck in ERROR state
    const errorIntegrations = await prisma.integration.findMany({
      where: {
        userId: session.user.id,
        status: "ERROR",
        updatedAt: {
          lt: new Date(Date.now() - 24 * 60 * 60 * 1000), // 24 hours ago
        },
      },
      select: {
        provider: true,
        updatedAt: true,
      },
      orderBy: { updatedAt: "asc" },
      take: MAX_INTEGRATIONS_FOR_HEALTH,
    });

    checks.push({
      name: "Error State Duration",
      status: errorIntegrations.length === 0 ? "pass" : "fail",
      message:
        errorIntegrations.length === 0
          ? "No integrations stuck in ERROR state"
          : `${errorIntegrations.length} integration(s) stuck in ERROR for >24h`,
      details: errorIntegrations.map((i) => ({
        provider: i.provider,
        errorSince: i.updatedAt,
      })),
    });

    if (errorIntegrations.length > 0) {
      overallStatus = "unhealthy";
    }

    // Check 3: Webhook processing
    const pendingWebhooks = await prisma.webhookEvent.count({
      where: {
        integration: {
          userId: session.user.id,
        },
        status: "PENDING",
        createdAt: {
          lt: new Date(Date.now() - 60 * 60 * 1000), // 1 hour ago
        },
      },
    });

    checks.push({
      name: "Webhook Processing",
      status: pendingWebhooks < 10 ? "pass" : "warn",
      message:
        pendingWebhooks < 10
          ? "Webhook queue processing normally"
          : `${pendingWebhooks} webhooks pending for >1 hour`,
      details: { pendingOld: pendingWebhooks },
    });

    if (pendingWebhooks >= 10 && overallStatus === "healthy") {
      overallStatus = "degraded";
    }

    // Check 4: Recent sync success rate
    const recentSyncs = await prisma.integrationSyncLog.findMany({
      where: {
        integration: {
          userId: session.user.id,
        },
        startedAt: {
          gte: new Date(Date.now() - 24 * 60 * 60 * 1000), // Last 24 hours
        },
      },
      select: {
        status: true,
      },
      orderBy: { startedAt: "desc" },
      take: MAX_SYNC_LOGS_FOR_HEALTH,
    });

    // Zero sync records is UNVERIFIED, not healthy. A rate computed from an
    // empty set previously defaulted to 100 and rendered as a pass, so an
    // integration that had never synced once reported "100% success rate
    // (0 syncs in 24h)". Connected-but-never-synced is an unknown, and the
    // only honest answer is that there is nothing to measure yet.
    const successfulSyncs = recentSyncs.filter(
      (s) => s.status === "SUCCESS",
    ).length;
    const successRate =
      recentSyncs.length > 0
        ? (successfulSyncs / recentSyncs.length) * 100
        : null;

    checks.push({
      name: "Sync Success Rate",
      status:
        successRate === null
          ? "unverified"
          : successRate >= 95
            ? "pass"
            : successRate >= 80
              ? "warn"
              : "fail",
      message:
        successRate === null
          ? "Unverified — no syncs recorded in the last 24 hours"
          : `${Math.round(successRate)}% success rate (${recentSyncs.length} syncs in 24h)`,
      details: {
        total: recentSyncs.length,
        successful: successfulSyncs,
        failed: recentSyncs.filter((s) => s.status === "FAILED").length,
        verified: successRate !== null,
      },
    });

    // An unverified check never downgrades overall health — absence of
    // evidence is not evidence of failure — but it must never be counted as a
    // pass either. The top-level status is reconciled below.
    if (
      successRate !== null &&
      successRate < 80 &&
      overallStatus !== "unhealthy"
    ) {
      overallStatus = successRate < 50 ? "unhealthy" : "degraded";
    }

    // Check 5: Failed webhooks
    const failedWebhooks = await prisma.webhookEvent.count({
      where: {
        integration: {
          userId: session.user.id,
        },
        status: "FAILED",
        retryCount: {
          gte: WEBHOOK_MAX_RETRIES, // RA-8481 — the one WebhookEvent retry limit
        },
      },
    });

    checks.push({
      name: "Failed Webhooks",
      status: failedWebhooks < 5 ? "pass" : "warn",
      message:
        failedWebhooks < 5
          ? "Minimal webhook failures"
          : `${failedWebhooks} webhooks failed after max retries`,
      details: { failedMaxRetries: failedWebhooks },
    });

    if (failedWebhooks >= 5 && overallStatus === "healthy") {
      overallStatus = "degraded";
    }

    // Check 6: Ascora integration freshness (RA-1237)
    const ascora = await (prisma as any).ascoraIntegration.findUnique({
      where: { userId: session.user.id },
      select: { isActive: true, lastSyncAt: true },
    });

    if (ascora) {
      const lastSync: Date | null = ascora.lastSyncAt ?? null;
      const ageMs = lastSync
        ? Date.now() - lastSync.getTime()
        : Number.POSITIVE_INFINITY;
      const stale = ageMs > 48 * 60 * 60 * 1000;
      const inactive = !ascora.isActive;

      const ascoraStatus: "pass" | "warn" | "fail" = inactive
        ? "fail"
        : stale
          ? "warn"
          : "pass";

      checks.push({
        name: "Ascora Liveness",
        status: ascoraStatus,
        message: inactive
          ? "Ascora integration is deactivated"
          : stale
            ? `Ascora last synced >${Math.floor(ageMs / 3_600_000)}h ago`
            : "Ascora integration is fresh",
        details: { isActive: ascora.isActive, lastSyncAt: lastSync },
      });

      if (inactive && overallStatus !== "unhealthy")
        overallStatus = "unhealthy";
      else if (stale && overallStatus === "healthy") overallStatus = "degraded";
    }

    // Check 7: DR-NRPG integration freshness (RA-1287)
    // The DrNrpgIntegration model uses a long-lived API key; the daily
    // dr-nrpg-liveness cron pings it and updates lastSyncAt. If the last
    // successful probe is older than 48h, surface as degraded so the user
    // is aware before silent dispatch failure compounds.
    const drNrpg = await (prisma as any).drNrpgIntegration.findUnique({
      where: { userId: session.user.id },
      select: { isActive: true, lastSyncAt: true, updatedAt: true },
    });

    if (drNrpg) {
      const lastSync: Date | null = drNrpg.lastSyncAt ?? null;
      const ageMs = lastSync
        ? Date.now() - lastSync.getTime()
        : Number.POSITIVE_INFINITY;
      const stale = ageMs > 48 * 60 * 60 * 1000;
      const inactive = !drNrpg.isActive;

      const status: "pass" | "warn" | "fail" = inactive
        ? "fail"
        : stale
          ? "warn"
          : "pass";
      const msg = inactive
        ? "DR-NRPG integration is deactivated (liveness cron auth failure)"
        : stale
          ? `DR-NRPG last synced >${Math.floor(ageMs / 3_600_000)}h ago`
          : "DR-NRPG integration is fresh";

      checks.push({
        name: "DR-NRPG Liveness",
        status,
        message: msg,
        details: {
          isActive: drNrpg.isActive,
          lastSyncAt: lastSync,
        },
      });

      if (inactive && overallStatus !== "unhealthy") {
        overallStatus = "unhealthy";
      } else if (stale && overallStatus === "healthy") {
        overallStatus = "degraded";
      }
    }

    // A run that measured nothing must not report the same word as a run that
    // measured everything and passed. "unverified" replaces "healthy" only
    // when nothing worse was found: a degraded or unhealthy verdict is a real
    // measurement and always takes precedence over an absence of one.
    const unverifiedChecks = checks.filter(
      (c) => c.status === "unverified",
    ).length;
    const reportedStatus: "healthy" | "degraded" | "unhealthy" | "unverified" =
      overallStatus === "healthy" && unverifiedChecks > 0
        ? "unverified"
        : overallStatus;

    return NextResponse.json({
      status: reportedStatus,
      checks,
      summary: {
        total: checks.length,
        passed: checks.filter((c) => c.status === "pass").length,
        warned: checks.filter((c) => c.status === "warn").length,
        failed: checks.filter((c) => c.status === "fail").length,
        unverified: unverifiedChecks,
      },
      timestamp: new Date().toISOString(),
    });
  } catch (error: any) {
    console.error("[Health Check] Error:", error);
    return NextResponse.json(
      {
        status: "unhealthy",
        error: "Failed to perform health check",
      },
      { status: 500 },
    );
  }
}
