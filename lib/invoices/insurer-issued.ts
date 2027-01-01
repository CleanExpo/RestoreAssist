/**
 * Insurer-issued invoices (RCTI) the restorer receives.
 *
 * Founder ruling 17/12/2026: an option that appears only for clients the
 * business has set up as an insurer (Client.clientKind = INSURER). Under some
 * insurer agreements the insurer issues the tax invoice for the restorer's
 * supply; the restorer records it here instead of issuing their own.
 *
 * Tax treatment is for the business and its accountant to confirm: this
 * records what the insurer issued and warns against a second tax invoice for
 * the same job; it does not decide how either is lodged.
 */
import { computeGstCents } from "@/lib/gst-rules";
import type { Country } from "@/lib/locale/format";

export interface RctiInput {
  rctiNumber: string;
  issueDate: Date;
  subtotalExGST: number;
  gstAmount: number;
  totalIncGST: number;
  reportId: string | null;
  overrideReason: string | null;
}

export type RctiValidation = { ok: true; value: RctiInput } | { ok: false; error: string };

function cents(v: unknown): number | null {
  const n = typeof v === "string" && /^\d+$/.test(v) ? Number(v) : v;
  return typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 1_000_000_000
    ? n
    : null;
}

/** A real calendar day written YYYY-MM-DD, as a date box sends it. */
function isoDay(v: unknown): Date | null {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return null;
  const d = new Date(`${v}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v ? d : null;
}

/**
 * An insurer that rounds GST line by line can print a little more than the rate
 * on the total. Anything beyond this is a typing slip.
 */
const GST_ROUNDING_CENTS = 100;

/**
 * Amounts are whole cents. GST left blank is worked out at the business's rate.
 * The printed figure can be lower (some or all of the work is GST-free), never
 * higher than the rate allows.
 */
export function validateRcti(body: unknown, country: Country): RctiValidation {
  if (!body || typeof body !== "object") {
    return { ok: false, error: "Send the insurer's invoice as a JSON object" };
  }
  const b = body as Record<string, unknown>;
  const rctiNumber = typeof b.rctiNumber === "string" ? b.rctiNumber.trim() : "";
  if (!rctiNumber || rctiNumber.length > 100) {
    return { ok: false, error: "Enter the insurer's invoice number (up to 100 characters)" };
  }
  const issueDate = isoDay(b.issueDate);
  if (!issueDate) {
    return { ok: false, error: "Enter the date the insurer issued it" };
  }
  const subtotalExGST = cents(b.subtotalExGST);
  if (subtotalExGST === null) {
    return { ok: false, error: "The amount before GST is whole cents, zero or more" };
  }
  const standardGst = computeGstCents(subtotalExGST, country);
  let gstAmount: number;
  if (b.gstAmount === undefined || b.gstAmount === null || b.gstAmount === "") {
    gstAmount = standardGst;
  } else {
    const g = cents(b.gstAmount);
    if (g === null) return { ok: false, error: "GST is whole cents, zero or more" };
    if (g > standardGst + GST_ROUNDING_CENTS) {
      return { ok: false, error: "That is more GST than the rate allows. Check the GST on the insurer's invoice" };
    }
    gstAmount = g;
  }
  const reportId = typeof b.reportId === "string" && b.reportId.trim() ? b.reportId.trim() : null;
  const reason = typeof b.overrideReason === "string" ? b.overrideReason.trim() : "";
  if (reason.length > 500) {
    return { ok: false, error: "Shorten the reason both tax invoices stand to 500 characters" };
  }
  return {
    ok: true,
    value: {
      rctiNumber,
      issueDate,
      subtotalExGST,
      gstAmount,
      totalIncGST: subtotalExGST + gstAmount,
      reportId,
      overrideReason: reason || null,
    },
  };
}
