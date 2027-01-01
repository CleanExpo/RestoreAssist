/**
 * Start the automatic authority-form send for a new job without holding up the
 * response (rule 13: fire-and-forget; a failed send never fails job creation).
 * ensureAutoAuthorityForm is idempotent per job, and the hourly follow-up
 * (cron authority-form-followups) sends for any job this misses.
 */
import { after } from "next/server";
import { ensureAutoAuthorityForm } from "@/lib/authority-forms/auto-send";

export function queueAutoAuthorityForm(reportId: string): void {
  const run = () =>
    ensureAutoAuthorityForm(reportId).catch((err) =>
      console.error("[auto-authority-form] send failed:", err),
    );
  try {
    after(run);
  } catch {
    // Outside a request scope after() throws; run without it.
    void run();
  }
}
