/**
 * SP-E: Storage mirror cron route.
 *
 * Schedule: every 10 minutes (vercel.json). Drains the StorageMirrorJob queue.
 *
 * Auth: header `Authorization: Bearer ${CRON_SECRET}` via
 *       `verifyCronAuth` — identical to other cron routes in the repo.
 */

import { NextRequest, NextResponse } from "next/server";
import { verifyCronAuth } from "@/lib/cron/auth";
import { gateScheduledCall } from "@/lib/cron/cron-slots";
import { processNextBatch } from "@/lib/queue/storage-mirror";

export async function GET(request: NextRequest) {
  const authError = verifyCronAuth(request);
  if (authError) return authError;
  const refused = await gateScheduledCall(request, "storage-mirror");
  if (refused) return refused;

  try {
    const stats = await processNextBatch({ maxJobs: 50 });
    return NextResponse.json({
      success: true,
      ...stats,
      timestamp: new Date().toISOString(),
    });
  } catch (err) {
    console.error("[Storage Mirror Cron] Error:", err);
    return NextResponse.json(
      { success: false, error: "Internal server error" },
      { status: 500 },
    );
  }
}

export async function POST(request: NextRequest) {
  return GET(request);
}
