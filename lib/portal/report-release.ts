/**
 * Founder ruling 17/12/2026: each business decides when its client gets the
 * first report — no condition, once the deposit is paid, or once the job is
 * paid in full. #2932 holds the emailed report; this holds the same report in
 * the customer portal (token link and signed-in client account). The business
 * always keeps the report; only the client-facing copy waits.
 *
 * One owner for the rule: firstReportReleaseHold() in booking-rules.ts.
 */
import { prisma } from "@/lib/prisma";
import {
  firstReportReleaseHold,
  loadRules,
} from "@/lib/authority-forms/booking-rules";

export type PortalReportRelease =
  | { held: false }
  | {
      held: true;
      condition: "DEPOSIT_PAID" | "FULL_PAID";
      /** Plain English for the client. */
      message: string;
      /** Relative link to an open invoice the client can pay, when one exists. */
      payUrl: string | null;
    };

export const HELD_MESSAGE = {
  DEPOSIT_PAID: "Your report will be available once your deposit is received.",
  FULL_PAID: "Your report will be available once payment is received.",
} as const;

/** Is this report held back from the client? Callers have already resolved access to it. */
export async function portalReportRelease(report: {
  id: string;
  workspaceId: string | null;
}): Promise<PortalReportRelease> {
  const rules = await loadRules(report.workspaceId);
  if (rules.firstReportRelease === "NONE") return { held: false };
  const hold = await firstReportReleaseHold(report.id, rules);
  if (!hold) return { held: false };
  const condition = rules.firstReportRelease;
  const invoice = await prisma.invoice.findFirst({
    where: {
      reportId: report.id,
      status: { in: ["SENT", "VIEWED", "PARTIALLY_PAID", "OVERDUE"] },
      publicToken: { not: null },
    },
    orderBy: { createdAt: "asc" },
    select: { publicToken: true, publicTokenExpiresAt: true },
  });
  const live =
    !!invoice?.publicToken &&
    (!invoice.publicTokenExpiresAt || invoice.publicTokenExpiresAt.getTime() > Date.now());
  return {
    held: true,
    condition,
    message: HELD_MESSAGE[condition],
    payUrl: live ? `/invoices/public/${encodeURIComponent(invoice!.publicToken!)}` : null,
  };
}
