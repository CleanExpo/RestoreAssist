/**
 * Next.js instrumentation hook — fires once per server runtime boot.
 *
 * RA-1349 (Vercel-native observability): the presence of this file with a
 * `register()` export enables Node runtime instrumentation, which Vercel
 * Observability needs to capture Spans. `onRequestError` forwards uncaught
 * RSC/route-handler request errors into the same structured `reportError()`
 * sink used everywhere else in the app, so they land in Vercel Function
 * logs (queryable/alertable) instead of only the server console.
 *
 * See docs/compliance/OBSERVABILITY-SETUP.md for the full stack.
 */
import type { Instrumentation } from "next";
import { isNodeRuntime } from "@/lib/env";
import { reportError } from "@/lib/observability";

export async function register() {
  if (!isNodeRuntime()) return;
  // RA-8843: the live web service watches that the scheduler outside it is
  // still calling in. A watch that cannot start must not stop the server.
  try {
    const { startSchedulerWatch } =
      await import("@/lib/cron/scheduler-deadman");
    startSchedulerWatch();
  } catch (error) {
    reportError(error, { stage: "scheduler-watch-start" });
  }
  // D-032: and runs the due jobs itself once that scheduler has gone silent.
  try {
    const { startSchedulerBackup } =
      await import("@/lib/cron/scheduler-backup");
    startSchedulerBackup();
  } catch (error) {
    reportError(error, { stage: "scheduler-backup-start" });
  }
}

export const onRequestError: Instrumentation.onRequestError = async (
  error,
  request,
  context,
) => {
  reportError(error, {
    route: request.path,
    stage: "onRequestError",
    routeType: context.routeType,
  });
};
