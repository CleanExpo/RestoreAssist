/**
 * Insurance excess split — bill the homeowner's excess separately from the
 * insurer's share of the same job.
 *
 * One draft invoice (the insurer's) is split in two:
 *   - a NEW homeowner invoice for the excess, GST-inclusive, and
 *   - a credit line on the insurer's invoice for the same amount, so the
 *     insurer is billed the balance.
 * The two invoices are linked (Invoice.excessParentInvoiceId), each has its
 * own number, public link, payments and reminders, and both carry the job's
 * reportId so they appear on the job.
 *
 * Every figure is worked out by the invoice's own line rule
 * (lib/invoices/rounding-line.ts), so the excess invoice totals exactly the
 * excess entered and the insurer invoice drops by exactly the same amount.
 * At 10% not every cent is reachable by one GST line, so the odd cent is a
 * second, GST-free Rounding line — the same rule RA-7650 uses.
 */
import {
  ROUNDING_LINE_CATEGORY,
  roundingLines,
  type RoundingLine,
} from "./rounding-line";

/** Category of the excess line on both invoices. */
export const EXCESS_LINE_CATEGORY = "Insurance excess";
/** Description of the odd-cent line that may accompany an excess line. */
export const EXCESS_ROUNDING_DESCRIPTION = "Insurance excess rounding";

export type PayerRole = "INSURER" | "HOMEOWNER";

/**
 * The split is an option, offered only when the invoice's client is one the
 * business has set up as an insurer (Client.clientType, see CLIENT_TYPES in
 * lib/invoices/payment-terms.ts). Founder ruling 17/12/2026: each business
 * chooses how it bills; a private or commercial client is billed in full.
 */
export function excessSplitAvailableFor(clientType: string | null | undefined): boolean {
  return clientType === "INSURER";
}

/** Lines that may carry a negative unit price: Rounding (RA-7650) and the excess credit. */
export function lineMayBeNegative(category: string | null | undefined): boolean {
  return category === ROUNDING_LINE_CATEGORY || category === EXCESS_LINE_CATEGORY;
}

/** True for a line the excess split created (so undoing the split removes exactly these). */
export function isExcessSplitLine(line: {
  category: string | null;
  description: string;
}): boolean {
  if (line.category === EXCESS_LINE_CATEGORY) return true;
  return (
    line.category === ROUNDING_LINE_CATEGORY &&
    line.description === EXCESS_ROUNDING_DESCRIPTION
  );
}

export interface ExcessLine extends RoundingLine {
  description: string;
  category: string;
  quantity: 1;
}

export interface ExcessSplitPlan {
  /** Lines of the new homeowner invoice; they total exactly the excess. */
  homeownerLines: ExcessLine[];
  /** Credit lines added to the insurer invoice; they total exactly minus the excess. */
  insurerCreditLines: ExcessLine[];
  homeownerTotals: { subtotalExGST: number; gstAmount: number; totalIncGST: number };
}

export class ExcessSplitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExcessSplitError";
  }
}

function label(lines: RoundingLine[], main: string): ExcessLine[] {
  return lines.map((l, i) => ({
    ...l,
    quantity: 1 as const,
    description: i === 0 ? main : EXCESS_ROUNDING_DESCRIPTION,
    category: i === 0 ? EXCESS_LINE_CATEGORY : ROUNDING_LINE_CATEGORY,
  }));
}

/**
 * Plan the split. `excessCents` is GST-inclusive and must be a whole number of
 * cents above zero and below the insurer invoice's current total.
 * `gstRatePercent` is the job's rate (the insurer invoice's own rate).
 */
export function planExcessSplit(input: {
  excessCents: number;
  insurerTotalIncGstCents: number;
  gstRatePercent: number;
  insurerInvoiceNumber: string;
  excessInvoiceNumber: string;
}): ExcessSplitPlan {
  const { excessCents, insurerTotalIncGstCents, gstRatePercent } = input;
  if (!Number.isInteger(excessCents) || excessCents <= 0) {
    throw new ExcessSplitError("Excess must be an amount above zero");
  }
  if (excessCents >= insurerTotalIncGstCents) {
    throw new ExcessSplitError(
      "Excess must be less than the invoice total, so the insurer still has a balance to pay",
    );
  }
  if (!Number.isFinite(gstRatePercent) || gstRatePercent < 0) {
    throw new ExcessSplitError("Invalid GST rate");
  }

  const homeownerLines = label(
    roundingLines(excessCents, gstRatePercent),
    `Insurance excess for this job (balance billed to the insurer on invoice ${input.insurerInvoiceNumber})`,
  );
  const insurerCreditLines = label(
    roundingLines(-excessCents, gstRatePercent),
    `Less insurance excess payable by the insured (invoice ${input.excessInvoiceNumber})`,
  );

  const homeownerTotals = homeownerLines.reduce(
    (acc, l) => ({
      subtotalExGST: acc.subtotalExGST + l.subtotal,
      gstAmount: acc.gstAmount + l.gstAmount,
      totalIncGST: acc.totalIncGST + l.total,
    }),
    { subtotalExGST: 0, gstAmount: 0, totalIncGST: 0 },
  );

  return { homeownerLines, insurerCreditLines, homeownerTotals };
}
