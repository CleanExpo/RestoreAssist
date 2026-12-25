import { NextRequest, NextResponse } from "next/server";
import { runCronJob, verifyCronAuth } from "@/lib/cron";
import { gateScheduledCall } from "@/lib/cron/cron-slots";
import { dailyRunSlot } from "@/lib/cron/production-schedule";
import type { CronJobResult } from "@/lib/cron";
import { emailFounder } from "@/lib/founding-trial/founder-digest";
import { runFoundingTrialProgramme } from "@/lib/founding-trial/programme";
import { prisma } from "@/lib/prisma";

export const maxDuration = 300;
export const dynamic = "force-dynamic";

/** The morning run has finished, or died, by this long after it was due. */
const MORNING_RUN_MS = 30 * 60 * 1000;

async function job(): Promise<CronJobResult> {
  const now = new Date();
  const slot = dailyRunSlot("founding-trial", now);
  if (now.getTime() - slot.getTime() < MORNING_RUN_MS) {
    return { itemsProcessed: 0, metadata: { waiting: "the morning run" } };
  }
  const run = await runFoundingTrialProgramme({ db: prisma, owedSince: slot });
  // Fails the job when it is refused: nobody else would then hear of it.
  const founder = await emailFounder(prisma, { now: new Date() });
  if (run.mailUnavailable) throw new Error("Founding Trial emails could not be sent: email is not configured");
  if (run.outOfTime) throw new Error(`Founding Trial hourly run out of time after ${run.checked} businesses`);
  return { itemsProcessed: run.sent, metadata: { ...run, founder } };
}

/**
 * Hourly: what the morning run (../founding-trial) owed and could not send, and
 * that cannot wait for tomorrow's. That is a business's last-chance notice and the
 * founder's own email. The scheduler does not repeat a daily job that failed, so
 * this does not depend on it. Nothing owed means nothing is sent.
 * ?dryRun=1 counts the last chances still owed and writes nothing.
 */
export async function GET(request: NextRequest) {
  const authError = verifyCronAuth(request);
  if (authError) return authError;

  const dryRun = request.nextUrl.searchParams.get("dryRun");
  if (dryRun === "1" || dryRun === "true") {
    const owedSince = dailyRunSlot("founding-trial", new Date());
    const run = await runFoundingTrialProgramme({ db: prisma, dryRun: true, owedSince });
    return NextResponse.json({ ...run, status: "dry-run" });
  }

  const refused = await gateScheduledCall(request, "founding-trial-owed");
  if (refused) return refused;

  return NextResponse.json(await runCronJob("founding-trial-owed", job));
}
