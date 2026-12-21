/**
 * Founder ruling 17/12/2026: how a business takes on a job is its own choice.
 * "We just give them the options."
 *
 * One owner for the business's booking rules and for deciding whether a job is
 * ready to book:
 *  - require a signed authority form before booking (on/off)
 *  - require a minimum deposit paid before booking (on/off; a fixed amount or a
 *    percentage of the job's quote)
 *  - who may book anyway, with a recorded reason (owner only, or owner or manager)
 *  - when the client's first report is released (no condition, deposit paid,
 *    or paid in full)
 *
 * Paid amounts are read from the job's own invoices (Invoice.amountPaid, cents).
 * A job with no workspace has no rules: nothing is gated.
 */
import { prisma } from "@/lib/prisma";
import { formatMoney } from "@/lib/locale/format";

export type DepositMode = "FIXED" | "PERCENT";
export type OverrideRole = "OWNER" | "OWNER_OR_MANAGER";
export type FirstReportRelease = "NONE" | "DEPOSIT_PAID" | "FULL_PAID";

export interface BookingRules {
  autoSendAuthorityForm: boolean;
  authorityFormIncludeRates: boolean;
  bookingRequiresSignedAuthority: boolean;
  bookingRequiresDeposit: boolean;
  bookingDepositMode: DepositMode | null;
  bookingDepositCents: number | null;
  bookingDepositPercent: number | null;
  bookingOverrideRole: OverrideRole;
  firstReportRelease: FirstReportRelease;
}

/** No workspace, no rules: nothing is sent automatically and nothing is gated. */
export const NO_RULES: BookingRules = {
  autoSendAuthorityForm: false,
  authorityFormIncludeRates: false,
  bookingRequiresSignedAuthority: false,
  bookingRequiresDeposit: false,
  bookingDepositMode: null,
  bookingDepositCents: null,
  bookingDepositPercent: null,
  bookingOverrideRole: "OWNER_OR_MANAGER",
  firstReportRelease: "NONE",
};

export const RULE_SELECT = {
  autoSendAuthorityForm: true,
  authorityFormIncludeRates: true,
  bookingRequiresSignedAuthority: true,
  bookingRequiresDeposit: true,
  bookingDepositMode: true,
  bookingDepositCents: true,
  bookingDepositPercent: true,
  bookingOverrideRole: true,
  firstReportRelease: true,
} as const;

export function normaliseRules(row: Partial<Record<keyof BookingRules, unknown>> | null): BookingRules {
  if (!row) return NO_RULES;
  const mode = row.bookingDepositMode === "PERCENT" ? "PERCENT" : row.bookingDepositMode === "FIXED" ? "FIXED" : null;
  const release = row.firstReportRelease;
  return {
    autoSendAuthorityForm: row.autoSendAuthorityForm === true,
    authorityFormIncludeRates: row.authorityFormIncludeRates === true,
    bookingRequiresSignedAuthority: row.bookingRequiresSignedAuthority === true,
    bookingRequiresDeposit: row.bookingRequiresDeposit === true,
    bookingDepositMode: mode,
    bookingDepositCents: typeof row.bookingDepositCents === "number" ? row.bookingDepositCents : null,
    bookingDepositPercent: typeof row.bookingDepositPercent === "number" ? row.bookingDepositPercent : null,
    bookingOverrideRole: row.bookingOverrideRole === "OWNER" ? "OWNER" : "OWNER_OR_MANAGER",
    firstReportRelease:
      release === "DEPOSIT_PAID" || release === "FULL_PAID" ? release : "NONE",
  };
}

export async function loadRules(workspaceId: string | null | undefined): Promise<BookingRules> {
  if (!workspaceId) return NO_RULES;
  const row = await prisma.workspace.findUnique({
    where: { id: workspaceId },
    select: RULE_SELECT,
  });
  return normaliseRules(row);
}

/** Invoice statuses whose payments no longer count toward the job. */
const VOID_STATUSES = ["CANCELLED", "WRITTEN_OFF", "REFUNDED"] as const;

export interface PaymentPosition {
  /** Cents paid across the job's live invoices. */
  paidCents: number;
  /** True when every live invoice is paid in full and at least one exists. */
  paidInFull: boolean;
  /** The quote total in cents, for a percentage deposit; null when none. */
  quoteCents: number | null;
}

export async function paymentPosition(reportId: string): Promise<PaymentPosition> {
  const [invoices, estimate] = await Promise.all([
    prisma.invoice.findMany({
      where: { reportId, status: { notIn: [...VOID_STATUSES] } },
      select: { amountPaid: true, amountDue: true, status: true },
      take: 200,
    }),
    prisma.estimate.findFirst({
      where: { reportId, totalIncGST: { not: null } },
      orderBy: { updatedAt: "desc" },
      select: { totalIncGST: true },
    }),
  ]);
  const paidCents = invoices.reduce((sum, i) => sum + Math.max(0, i.amountPaid), 0);
  const paidInFull =
    invoices.length > 0 &&
    invoices.every((i) => i.status === "PAID" || i.amountDue <= 0);
  const quoteCents =
    estimate?.totalIncGST != null ? Math.round(estimate.totalIncGST * 100) : null;
  return { paidCents, paidInFull, quoteCents };
}

/** The deposit the business requires for this job, in cents, or null if it can't be worked out. */
export function requiredDepositCents(rules: BookingRules, position: PaymentPosition): number | null {
  if (!rules.bookingRequiresDeposit) return 0;
  if (rules.bookingDepositMode === "PERCENT") {
    if (position.quoteCents == null || rules.bookingDepositPercent == null) return null;
    return Math.ceil((position.quoteCents * rules.bookingDepositPercent) / 100);
  }
  return rules.bookingDepositCents ?? null;
}

export async function clientHasSigned(reportId: string): Promise<boolean> {
  const signed = await prisma.authorityFormSignature.findFirst({
    where: {
      signatoryRole: "CLIENT",
      signedAt: { not: null },
      instance: { reportId, status: { not: "CANCELLED" } },
    },
    select: { id: true },
  });
  return !!signed;
}

export interface Readiness {
  ready: boolean;
  /** Plain-English reasons the job can't be booked yet. Empty when ready. */
  reasons: string[];
  signatureRequired: boolean;
  signed: boolean;
  depositRequired: boolean;
  requiredCents: number | null;
  paidCents: number;
}

export async function evaluateReadiness(
  reportId: string,
  rules: BookingRules,
  country: "AU" | "NZ" = "AU",
  /**
   * Put dollar figures in the reasons. Off unless the caller has checked
   * canSeeMoney (RA-8494): a technician sees that a deposit is owed, not how much.
   */
  opts: { showAmounts?: boolean } = {},
): Promise<Readiness> {
  const reasons: string[] = [];
  const signed = rules.bookingRequiresSignedAuthority ? await clientHasSigned(reportId) : true;
  if (rules.bookingRequiresSignedAuthority && !signed) {
    reasons.push("The client hasn't signed the authority form yet.");
  }
  let requiredCents: number | null = 0;
  let paidCents = 0;
  if (rules.bookingRequiresDeposit) {
    const position = await paymentPosition(reportId);
    paidCents = position.paidCents;
    requiredCents = requiredDepositCents(rules, position);
    if (requiredCents == null) {
      reasons.push(
        rules.bookingDepositMode === "PERCENT"
          ? "A deposit is required, but this job has no quote to work it out from."
          : "A deposit is required, but no deposit amount is set in your booking rules.",
      );
    } else if (paidCents < requiredCents) {
      reasons.push(
        opts.showAmounts
          ? `A deposit of ${formatMoney(requiredCents, country)} is required; ${formatMoney(paidCents, country)} has been paid.`
          : "The required deposit hasn't been paid in full yet.",
      );
    }
  }
  return {
    ready: reasons.length === 0,
    reasons,
    signatureRequired: rules.bookingRequiresSignedAuthority,
    signed,
    depositRequired: rules.bookingRequiresDeposit,
    requiredCents,
    paidCents,
  };
}

/** May this role book anyway, with a reason? Roles come from the database. */
export function roleMayOverride(role: string | null | undefined, rules: BookingRules): boolean {
  if (role === "ADMIN") return true;
  return rules.bookingOverrideRole === "OWNER_OR_MANAGER" && role === "MANAGER";
}

/**
 * Is the client's first report held back? The business always has the report;
 * only the client-facing send and portal release wait for the payment rule.
 */
export async function firstReportReleaseHold(
  reportId: string,
  rules: BookingRules,
): Promise<string | null> {
  if (rules.firstReportRelease === "NONE") return null;
  const position = await paymentPosition(reportId);
  if (rules.firstReportRelease === "FULL_PAID") {
    return position.paidInFull
      ? null
      : "Your booking rules release the report to the client once the job is paid in full.";
  }
  // DEPOSIT_PAID: the business's deposit rule when it has one, else any payment.
  const required = rules.bookingRequiresDeposit ? requiredDepositCents(rules, position) : 1;
  if (required == null || position.paidCents < Math.max(required, 1)) {
    return "Your booking rules release the report to the client once the deposit is paid.";
  }
  return null;
}
