/**
 * The one health verdict: can the database be reached, and are the settings the
 * app cannot run without present? /api/health shows it; a client's own copy
 * reports `ok` (lib/self-host/beacon.ts).
 *
 * `env.missing` names settings. That is RestoreAssist staff detail, so a caller
 * decides who may see it.
 */
import { Prisma } from "@prisma/client";
import { getEnvStatus } from "@/lib/env-check";
import { prisma } from "@/lib/prisma";

export interface CheckResult {
  status: string;
  latencyMs?: number;
  missing?: readonly string[];
}

export interface HealthChecks {
  database: CheckResult;
  env: CheckResult;
  /** False when any check is an error. A degraded check still serves traffic. */
  ok: boolean;
}

// Wave-V: cache the database connectivity probe so 15-min smoke pings,
// uptime monitors, and dashboard polling don't all pay the 1s+ Supabase
// pooler-establishment cost on every request.
//
// TTL is short enough that a sudden DB outage is detected within ~10s
// (acceptable for synthetic monitoring) but long enough that bursty
// traffic (e.g. a status page pinging every second after a deploy)
// doesn't multiply the connection cost.
const DB_CHECK_CACHE_TTL_MS = 10_000;
let cachedDbCheck: { result: CheckResult; expiresAt: number } | null = null;

async function getDatabaseCheck(): Promise<CheckResult> {
  const now = Date.now();
  if (cachedDbCheck && cachedDbCheck.expiresAt > now) {
    return cachedDbCheck.result;
  }

  let result: CheckResult;
  try {
    const dbStart = Date.now();
    await prisma.$queryRaw(Prisma.sql`SELECT 1`);
    result = { status: "ok", latencyMs: Date.now() - dbStart };
  } catch (err) {
    const code =
      err && typeof err === "object" && "code" in err
        ? String((err as { code?: string }).code)
        : "unknown";
    result = {
      status: "error",
      // Surface connectivity class so operators don't chase app bugs.
      ...(code === "ECONNREFUSED" || code === "P1001"
        ? { missing: ["DATABASE_REACHABLE"] as const }
        : {}),
    };
  }

  cachedDbCheck = { result, expiresAt: now + DB_CHECK_CACHE_TTL_MS };
  return result;
}

// RA-1799 / RA-1801 / RA-1802 / RA-1803 — without surfacing missing
// webhook secrets here, the only signal was per-request 500s. Now uptime
// monitoring picks up the missing-secret state on the next health probe.
function getEnvCheck(): CheckResult {
  const { missingRequired, missingRecommended } = getEnvStatus();
  if (missingRequired.length > 0) {
    return { status: "error", missing: missingRequired };
  }
  if (missingRecommended.length > 0) {
    return { status: "degraded", missing: missingRecommended };
  }
  return { status: "ok" };
}

export async function runHealthChecks(): Promise<HealthChecks> {
  const database = await getDatabaseCheck();
  const env = getEnvCheck();
  return {
    database,
    env,
    ok: database.status !== "error" && env.status !== "error",
  };
}
