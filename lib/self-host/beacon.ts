/**
 * Health beacon: a client's own copy tells RestoreAssist its release version and
 * whether its health check passes, once after start-up and once a day.
 *
 * It runs on timers that nothing waits for, gives up after BEACON_TIMEOUT_MS,
 * and never throws, so it cannot slow or stop the server. It does nothing on
 * the shared deployment. What is sent: lib/self-host/beacon-report.ts.
 */
import { PRODUCTION_APP_URL } from "@/lib/app-url";
import { readEnv } from "@/lib/env";
import { isLicenceEnforcedNow } from "@/lib/licence/licence";
import { runHealthChecks } from "@/lib/ops/health-checks";
import {
  BEACON_PATH,
  beaconReportSchema,
  type BeaconReport,
} from "@/lib/self-host/beacon-report";

export const BEACON_FIRST_MS = 60_000;
export const BEACON_EVERY_MS = 24 * 60 * 60 * 1000;
const BEACON_TIMEOUT_MS = 10_000;

async function isHealthy(): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      runHealthChecks().then((checks) => checks.ok),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), BEACON_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export async function sendBeacon(): Promise<void> {
  const licence = readEnv("RESTOREASSIST_LICENCE")?.trim();
  if (!licence) return;
  const version = beaconReportSchema.shape.version.safeParse(
    readEnv("GIT_SHA")?.trim(),
  );
  const report: BeaconReport = {
    licence,
    version: version.success ? version.data : "unknown",
    healthy: await isHealthy(),
  };
  try {
    const response = await fetch(`${PRODUCTION_APP_URL}${BEACON_PATH}`, {
      method: "POST",
      // A redirect would carry the licence to another address.
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(report),
      signal: AbortSignal.timeout(BEACON_TIMEOUT_MS),
    });
    await response.body?.cancel().catch(() => {});
    if (!response.ok) {
      console.info(`[beacon] not accepted: HTTP ${response.status}`);
    }
  } catch {
    // The error itself is left out: it can quote the request.
    console.info("[beacon] could not reach RestoreAssist; trying again tomorrow");
  }
}

let stopBeacon: (() => void) | null = null;

/** Start the beacon on a client's own copy. Returns a stop function. */
export function startBeacon(): () => void {
  if (!isLicenceEnforcedNow()) return () => {};
  if (stopBeacon) return stopBeacon;

  const run = () => void sendBeacon();
  let daily: ReturnType<typeof setInterval> | undefined;
  const first = setTimeout(() => {
    run();
    daily = setInterval(run, BEACON_EVERY_MS);
    daily.unref?.();
  }, BEACON_FIRST_MS);
  first.unref?.();
  stopBeacon = () => {
    clearTimeout(first);
    clearInterval(daily);
    stopBeacon = null;
  };
  return stopBeacon;
}
