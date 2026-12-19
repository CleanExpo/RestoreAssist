import { NextRequest, NextResponse } from "next/server";
import { verifyCronAuth, runCronJob } from "@/lib/cron";
import { gateScheduledCall } from "@/lib/cron/cron-slots";
import { sendInvoiceReminders } from "@/lib/invoices/overdue-reminders";

export const maxDuration = 300;
export const dynamic = "force-dynamic";

function isDryRun(request: NextRequest): boolean {
  const value = request.nextUrl.searchParams.get("dryRun");
  return value === "1" || value === "true";
}

/**
 * Cron endpoint: payment reminders for unpaid invoices (CRM audit fix 1).
 * Daily at 21:00 UTC (07:00 AEST). Sends only for businesses that have
 * switched reminders on; see lib/invoices/overdue-reminders.ts.
 */
export async function GET(request: NextRequest) {
  const authError = verifyCronAuth(request);
  if (authError) return authError;

  // Dry-run writes nothing, so it neither claims a slot nor records a run.
  if (isDryRun(request)) {
    const result = await sendInvoiceReminders({ dryRun: true });
    return NextResponse.json({ ...result, status: "dry-run" });
  }

  const refused = await gateScheduledCall(request, "invoice-reminders");
  if (refused) return refused;

  const result = await runCronJob("invoice-reminders", () => sendInvoiceReminders());
  return NextResponse.json(result);
}
