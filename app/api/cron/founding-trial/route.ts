import { NextRequest, NextResponse } from "next/server";
import { runCronJob, verifyCronAuth } from "@/lib/cron";
import { gateScheduledCall } from "@/lib/cron/cron-slots";
import type { CronJobResult } from "@/lib/cron";
import { emailFounder } from "@/lib/founding-trial/founder-digest";
import { fileOutstanding } from "@/lib/founding-trial/planning";
import { runFoundingTrialProgramme } from "@/lib/founding-trial/programme";
import { reportError } from "@/lib/observability";
import { prisma } from "@/lib/prisma";

export const maxDuration = 300;
export const dynamic = "force-dynamic";

/** Filing in Linear stops here, leaving time for the founder's email. */
const FILING_UNTIL_MS = 260_000;

async function job(): Promise<CronJobResult> {
  const now = new Date();
  const run = await runFoundingTrialProgramme({ db: prisma });
  // The businesses' notices are out. A fault below must not mark the run failed
  // and lose that record, so each is reported and stepped over.
  const planning = await fileOutstanding(prisma, undefined, now.getTime() + FILING_UNTIL_MS).catch((err) => {
    reportError(err, { stage: "founding-trial.file-outstanding" });
    return null;
  });
  const founder = await emailFounder(prisma, { now: new Date() }).catch((err) => {
    reportError(err, { stage: "founding-trial.founder-email" });
    return "failed" as const;
  });
  // Recorded as failed, so it is seen. The app does not run a failed daily job
  // again, so what cannot wait for tomorrow is left to founding-trial-owed.
  if (run.mailUnavailable) throw new Error("Founding Trial emails could not be sent: email is not configured");
  if (run.outOfTime) throw new Error(`Founding Trial run out of time after ${run.checked} businesses`);
  return { itemsProcessed: run.sent, metadata: { ...run, planning, founder } };
}

/**
 * Daily at 22:00 UTC (8:00 AEST): end-of-trial notices, weekly feedback and
 * its follow-up, feedback still waiting to reach Linear, and the founder's
 * summary. ?dryRun=1 counts what is due and writes nothing.
 */
export async function GET(request: NextRequest) {
  const authError = verifyCronAuth(request);
  if (authError) return authError;

  const dryRun = request.nextUrl.searchParams.get("dryRun");
  if (dryRun === "1" || dryRun === "true") {
    const run = await runFoundingTrialProgramme({ db: prisma, dryRun: true });
    return NextResponse.json({ ...run, status: "dry-run" });
  }

  const refused = await gateScheduledCall(request, "founding-trial");
  if (refused) return refused;

  return NextResponse.json(await runCronJob("founding-trial", job));
}
