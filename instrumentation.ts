/**
 * Next.js instrumentation hook — fires once per server runtime boot.
 *
 * RA-1349: `onRequestError` forwards uncaught RSC/route-handler request errors
 * into the structured `reportError()` sink (one `[error]` JSON line on stderr)
 * used everywhere else in the app. Production is the DigitalOcean app, where
 * stderr is the app's runtime log; the Vercel project is the sandbox. URLs
 * that carry a secret token are redacted before logging.
 *
 * See docs/compliance/OBSERVABILITY-SETUP.md for the full stack.
 */
import type { Instrumentation } from "next";
import { isNodeRuntime, readEnv } from "@/lib/env";
import { redactRoutePath, reportError } from "@/lib/observability-report";

export async function register() {
  if (!isNodeRuntime()) return;
  // Errors nobody caught still leave one structured line behind.
  const { installProcessErrorHandlers } =
    await import("@/lib/observability-process");
  installProcessErrorHandlers();
  // Self-hosted licence: checked at start-up (then daily, on first use after
  // 24 hours). Logs the state only.
  if (readEnv("SELF_HOSTED") === "true") {
    try {
      const { getLicenceStatus } = await import("@/lib/licence/licence");
      const status = getLicenceStatus();
      console.info(`[licence] ${status.state}: ${status.message}`);
    } catch (error) {
      console.error("[licence] start-up check failed", error);
    }
    // Tells RestoreAssist the version and health of this copy, and nothing
    // else, on a timer nothing waits for (lib/self-host/beacon.ts).
    try {
      const { startBeacon } = await import("@/lib/self-host/beacon");
      startBeacon();
    } catch (error) {
      reportError(error, { stage: "beacon-start" });
    }
  }
  // RA-8843: the live web service watches that the production jobs are still
  // running. A watch that cannot start must not stop the server.
  try {
    const { startSchedulerWatch } =
      await import("@/lib/cron/scheduler-deadman");
    startSchedulerWatch();
  } catch (error) {
    reportError(error, { stage: "scheduler-watch-start" });
  }
  // D-033: and runs the due jobs itself, with GitHub as the backup caller.
  try {
    const { startSchedulerBackup } =
      await import("@/lib/cron/scheduler-backup");
    startSchedulerBackup();
  } catch (error) {
    reportError(error, { stage: "scheduler-backup-start" });
  }
  // The app checks its own /api/health and emails CRON_ALERT_EMAIL when it
  // keeps failing (lib/ops/health-watch.ts).
  try {
    const { startHealthWatch } = await import("@/lib/ops/health-watch");
    startHealthWatch();
  } catch (error) {
    reportError(error, { stage: "health-watch-start" });
  }
}

export const onRequestError: Instrumentation.onRequestError = async (
  error,
  request,
  context,
) => {
  reportError(error, {
    route: redactRoutePath(request.path),
    method: request.method,
    stage: "onRequestError",
    routeType: context.routeType,
    digest: (error as { digest?: string } | null | undefined)?.digest,
  });
};
