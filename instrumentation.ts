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
import { isNodeRuntime } from "@/lib/env";
import { redactRoutePath, reportError } from "@/lib/observability-report";

export async function register() {
  if (!isNodeRuntime()) return;
  // Errors nobody caught still leave one structured line behind.
  const { installProcessErrorHandlers } =
    await import("@/lib/observability-process");
  installProcessErrorHandlers();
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
  // Errors reported anywhere in the app are emailed as a digest to
  // CRON_ALERT_EMAIL (lib/ops/error-alert.ts), so a failing route is not
  // only a line in a log nobody reads.
  try {
    const { startErrorAlerts } = await import("@/lib/ops/error-alert");
    startErrorAlerts();
  } catch (error) {
    reportError(error, { stage: "error-alerts-start" });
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
