import { NextRequest, NextResponse } from "next/server";
import { verifyCronAuth, runCronJob } from "@/lib/cron";
import { gateScheduledCall } from "@/lib/cron/cron-slots";
import { sendReadingsDueReminders } from "@/lib/cron/readings-due";

export const maxDuration = 60;
export const dynamic = "force-dynamic";

function isDryRun(request: NextRequest): boolean {
  const value = request.nextUrl.searchParams.get("dryRun");
  return value === "1" || value === "true";
}

/**
 * Cron endpoint: drying readings due (lib/cron/readings-due.ts).
 * Live host: the production schedule (lib/cron/production-schedule.ts,
 * daily@02), so a job with no readings by midday Brisbane time gets a nudge
 * while the technician can still take them that day.
 */
export async function GET(request: NextRequest) {
  const authError = verifyCronAuth(request);
  if (authError) return authError;

  // Dry-run writes nothing, not even CronJobRun.
  if (isDryRun(request)) {
    const result = await sendReadingsDueReminders({ dryRun: true });
    return NextResponse.json({ ...result, status: "dry-run" });
  }

  const refused = await gateScheduledCall(request, "readings-due");
  if (refused) return refused;

  const result = await runCronJob("readings-due", () => sendReadingsDueReminders());
  return NextResponse.json(result);
}
