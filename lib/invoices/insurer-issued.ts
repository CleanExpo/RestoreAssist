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
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  return typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 1_000_000_000
    ? n
    : null;
}

/** Amounts are whole cents. GST left blank is worked out at the business's rate. */
export function validateRcti(body: unknown, country: Country): RctiValidation {
  if (!body || typeof body !== "object") {
    return { ok: false, error: "Send the insurer's invoice as a JSON object" };
  }
  const b = body as Record<string, unknown>;
  const rctiNumber = typeof b.rctiNumber === "string" ? b.rctiNumber.trim() : "";
  if (!rctiNumber || rctiNumber.length > 100) {
    return { ok: false, error: "Enter the insurer's invoice number (up to 100 characters)" };
  }
  const issueDate = new Date(String(b.issueDate ?? ""));
  if (Number.isNaN(issueDate.getTime())) {
    return { ok: false, error: "Enter the date the insurer issued it" };
  }
  const subtotalExGST = cents(b.subtotalExGST);
  if (subtotalExGST === null) {
    return { ok: false, error: "The amount before GST is whole cents, zero or more" };
  }
  let gstAmount: number;
  if (b.gstAmount === undefined || b.gstAmount === null || b.gstAmount === "") {
    gstAmount = computeGstCents(subtotalExGST, country);
  } else {
    const g = cents(b.gstAmount);
    if (g === null) return { ok: false, error: "GST is whole cents, zero or more" };
    gstAmount = g;
  }
  const reportId = typeof b.reportId === "string" && b.reportId.trim() ? b.reportId.trim() : null;
  const reason = typeof b.overrideReason === "string" ? b.overrideReason.trim() : "";
  return {
    ok: true,
    value: {
      rctiNumber,
      issueDate,
      subtotalExGST,
      gstAmount,
      totalIncGST: subtotalExGST + gstAmount,
      reportId,
      overrideReason: reason ? reason.slice(0, 500) : null,
    },
  };
}
