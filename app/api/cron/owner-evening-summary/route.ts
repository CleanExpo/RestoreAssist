import { NextRequest, NextResponse } from "next/server";
import { verifyCronAuth, runCronJob } from "@/lib/cron";
import { runOwnerEveningSummary } from "@/lib/cron/owner-evening-summary";

export const maxDuration = 60;
export const dynamic = "force-dynamic";

/**
 * Cron endpoint: owner evening summary email (founder, 17/12/2026). Opt-in per
 * workspace, default off. Bearer-token gated by CRON_SECRET (fails closed).
 */
export async function GET(request: NextRequest) {
  const authError = verifyCronAuth(request);
  if (authError) return authError;

  const result = await runCronJob("owner-evening-summary", () => runOwnerEveningSummary());
  return NextResponse.json(result);
}
