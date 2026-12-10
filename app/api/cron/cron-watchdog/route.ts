import { NextRequest, NextResponse } from "next/server";
import { verifyCronAuth, runCronJob } from "@/lib/cron";
import { gateScheduledCall } from "@/lib/cron/cron-slots";
import { prisma } from "@/lib/prisma";
import { readEnv } from "@/lib/env";
import { sendWatchdogAlertOncePerSlot } from "@/lib/cron/watchdog-alert";
import {
  PRODUCTION_MONITORED_CRONS,
  analyzeCronHealth,
  renderCronAlertHtml,
  type CronJobSummary,
} from "@/lib/cron/expected-jobs";

export const maxDuration = 60;
export const dynamic = "force-dynamic";

/**
 * GET /api/cron/cron-watchdog — RA-7026 follow-up.
 *
 * The detection layer that makes silent cron failures impossible to miss.
 * Reads the CronJobRun audit table, computes each monitored job's last
 * success + consecutive failures, and — when anything is never-succeeded,
 * stale, or repeatedly failing — emails the operator a digest.
 *
 * Why this exists: the Ascora historical sync failed for four straight nights
 * with every failure recorded in CronJobRun, yet nothing told anyone. This
 * closes that gap.
 *
 * Recipient: CRON_ALERT_EMAIL. If unset the run still SUCCEEDS (so the watchdog
 * itself never pages) but logs loudly that alerts are unconfigured.
 */

/** Bound the "never succeeded" failure count; must exceed the weekly cadence. */
const LOOKBACK_DAYS = 14;

async function buildSummary(jobName: string, windowStart: Date): Promise<CronJobSummary> {
  const lastSuccess = await prisma.cronJobRun.findFirst({
    where: { jobName, status: "completed" },
    orderBy: { startedAt: "desc" },
    select: { startedAt: true },
  });

  const consecutiveFailures = await prisma.cronJobRun.count({
    where: lastSuccess
      ? { jobName, status: "failed", startedAt: { gt: lastSuccess.startedAt } }
      : { jobName, status: "failed", startedAt: { gte: windowStart } },
  });

  return {
    jobName,
    lastSuccessAt: lastSuccess?.startedAt ?? null,
    consecutiveFailures,
  };
}

export async function GET(request: NextRequest) {
  const authError = verifyCronAuth(request);
  if (authError) return authError;
  const refused = await gateScheduledCall(request, "cron-watchdog");
  if (refused) return refused;

  const result = await runCronJob("cron-watchdog", async () => {
    const now = new Date();
    const windowStart = new Date(now.getTime() - LOOKBACK_DAYS * 24 * 60 * 60 * 1000);

    // RA-7645: only the jobs the live schedule runs. Excluded routes never
    // run in production by decision and would page as never-succeeded daily.
    const summaries = await Promise.all(
      PRODUCTION_MONITORED_CRONS.map((c) => buildSummary(c.jobName, windowStart)),
    );

    const report = analyzeCronHealth(PRODUCTION_MONITORED_CRONS, summaries, now);

    let alerted = false;
    let alertSkipped: string | undefined;
    if (!report.healthy) {
      const to = readEnv("CRON_ALERT_EMAIL")?.trim();
      if (to) {
        // RA-8215: at most one alert email per watchdog slot (the 24-hour
        // slot from its scheduled UTC hour), even if the watchdog runs twice
        // in that slot. See lib/cron/watchdog-alert.ts.
        const outcome = await sendWatchdogAlertOncePerSlot({
          to,
          subject: `RestoreAssist cron alert: ${report.problems.length} job(s) unhealthy`,
          html: renderCronAlertHtml(report),
          now,
        });
        alerted = outcome.alerted;
        if (!outcome.alerted) alertSkipped = outcome.reason;
      } else {
        console.error(
          "[cron-watchdog] CRON_ALERT_EMAIL unset — cron health problems detected but NOT emailed:",
          report.problems.map((p) => `${p.jobName}:${p.kind}`).join(", "),
        );
      }
    }

    return {
      itemsProcessed: report.problems.length,
      metadata: {
        healthy: report.healthy,
        monitoredCount: report.monitoredCount,
        alerted,
        ...(alertSkipped ? { alertSkipped } : {}),
        problems: report.problems.map((p) => ({
          jobName: p.jobName,
          kind: p.kind,
          detail: p.detail,
        })),
      },
    };
  });

  return NextResponse.json(result);
}

/** POST — manual trigger (same auth), useful for testing the alert path. */
export async function POST(request: NextRequest) {
  return GET(request);
}
