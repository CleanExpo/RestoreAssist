/**
 * GET /api/cron/authority-form-followups — founder ruling 17/12/2026.
 *
 * Hourly. Handler in lib/cron/authority-form-followups.ts; wrapped here in
 * runCronJob for overlap protection and the audit trail, like sibling crons.
 * Sends nothing for a business that hasn't switched automatic authority
 * forms on (existing businesses start with it off).
 */
import { NextRequest, NextResponse } from "next/server";
import { verifyCronAuth } from "@/lib/cron/auth";
import { gateScheduledCall } from "@/lib/cron/cron-slots";
import { runCronJob } from "@/lib/cron/runner";
import { runAuthorityFormFollowUps } from "@/lib/cron/authority-form-followups";

export async function GET(request: NextRequest) {
  const authError = verifyCronAuth(request);
  if (authError) return authError;
  const refused = await gateScheduledCall(request, "authority-form-followups");
  if (refused) return refused;

  try {
    const result = await runCronJob(
      "authority-form-followups",
      runAuthorityFormFollowUps,
    );
    return NextResponse.json({
      success: true,
      ...result,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    console.error("[cron/authority-form-followups] Unhandled error:", error);
    return NextResponse.json(
      { success: false, error: "Internal server error" },
      { status: 500 },
    );
  }
}
