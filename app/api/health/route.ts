import { NextRequest, NextResponse } from "next/server";
import { applyRateLimit } from "@/lib/rate-limiter";
import { runHealthChecks, type CheckResult } from "@/lib/ops/health-checks";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import {
  verifyAdminFromDb,
  verifyPlatformSupportOperator,
} from "@/lib/admin-auth";

const startTime = Date.now();

// Environment variable names are RestoreAssist staff detail. Anonymous callers
// (uptime monitors, release verification) get status only.
async function callerIsOperator(): Promise<boolean> {
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) return false;
    const auth = await verifyAdminFromDb(session);
    return !(await verifyPlatformSupportOperator(auth)).response;
  } catch {
    return false;
  }
}

export async function GET(request: NextRequest) {
  // Health must not depend on durable (DB) rate limiting — otherwise a
  // downed Postgres makes /api/health itself unusable for diagnosis.
  const rateLimited = await applyRateLimit(request, {
    maxRequests: 60,
    windowMs: 60_000,
    prefix: "health",
    memoryOnly: true,
  });
  if (rateLimited) return rateLimited;

  const { database, env, ok } = await runHealthChecks();
  const operator = await callerIsOperator();
  const checks: Record<string, CheckResult> = {
    database,
    env: operator ? env : { status: env.status },
  };

  // Aggregate. Any error → 503 + degraded. Any degraded but no errors →
  // 200 + degraded (still serving traffic, but operator should look).
  const statuses = Object.values(checks).map((c) => c.status);
  const overall = ok && !statuses.includes("degraded") ? "ok" : "degraded";
  const httpStatus = ok ? 200 : 503;

  return NextResponse.json(
    {
      status: overall,
      timestamp: new Date().toISOString(),
      uptime: Math.round((Date.now() - startTime) / 1000),
      version: process.env.NEXT_PUBLIC_APP_VERSION || "1.0.0",
      deploymentSha:
        process.env.VERCEL_GIT_COMMIT_SHA || process.env.GIT_SHA || null,
      checks,
    },
    {
      status: httpStatus,
      headers: { "Cache-Control": "no-store" },
    },
  );
}
