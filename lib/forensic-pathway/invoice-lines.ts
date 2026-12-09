/**
 * Forensic / biohazard job: the one source of lines for the cost estimate AND
 * the invoice. Both call buildForensicInvoice(); neither copies a rate or a
 * rule. Money is whole cents; GST comes from lib/gst-rules.ts.
 *
 * Rules, from the hand-run forensic clean that proved the method (founder,
 * 07/12/2026):
 *  - labour is billed at least 4 hours for EVERY visit;
 *  - AFD and dehumidifier hire are $100 per day (overridable, because the AFD
 *    national cap change lives in its own branch);
 *  - the tip fee is a pass-through at cost and never counts toward the
 *    minimum charge;
 *  - the minimum charge is $2,500 ex GST: one adjustment line reaches it;
 *  - default payment terms are 14 days.
 *
 * Limits (founder ruling, 08/12/2026): an invoice is refused over $10,000,000
 * ex GST, over 366 visits, or over 24 hours (worked, or call-out) on a visit.
 *
 * Default rates are RA-8967's ex-GST price list. RA-8967 moves them into
 * CompanyPricingConfig; until then callers may pass `rates`.
 */
import { getGstTreatment, type Country } from "@/lib/gst-rules";

export const FORENSIC_MIN_LABOUR_HOURS = 4;
export const FORENSIC_MINIMUM_CHARGE_CENTS = 250_000;
export const FORENSIC_DEFAULT_TERMS_DAYS = 14;
export const FORENSIC_MAX_VISITS = 366;
export const FORENSIC_MAX_HOURS_PER_VISIT = 24;
/** $10,000,000 ex GST. */
export const FORENSIC_MAX_SUBTOTAL_CENTS = 1_000_000_000;

export interface ForensicRateCard {
  afterHoursCallOutPerHourCents: number;
  chemicalsCents: number;
  foggerCents: number;
  ozoneCents: number;
  afdDailyCents: number;
  afdFilterCents: number;
  dehumidifierDailyCents: number;
  materialsCents: number;
  labourSaturdayPerHourCents: number;
  labourWeekdayPerHourCents: number;
}

export const DEFAULT_FORENSIC_RATES: ForensicRateCard = {
  afterHoursCallOutPerHourCents: 15_000,
  chemicalsCents: 25_000,
  foggerCents: 8_000,
  ozoneCents: 25_000,
  afdDailyCents: 10_000,
  afdFilterCents: 4_500,
  dehumidifierDailyCents: 10_000,
  materialsCents: 12_000,
  labourSaturdayPerHourCents: 15_000,
  labourWeekdayPerHourCents: 8_500,
};

export interface ForensicVisit {
  date: string;
  dayType: "weekday" | "saturday";
  hoursWorked: number;
  afterHoursCallOutHours?: number;
}

export interface ForensicInvoiceInput {
  visits: ForensicVisit[];
  /** Each of these is a count of units used on the job (usually 0 or 1). */
  chemicalsQty?: number;
  foggerQty?: number;
  ozoneQty?: number;
  afdDays: number;
  afdFilterQty: number;
  dehumidifierDays: number;
  materialsQty?: number;
  /** Tip fee actually charged, ex GST, in whole cents. */
  tipFeeCents?: number;
  rates?: Partial<ForensicRateCard>;
  country?: Country;
  termsDays?: number;
}

export interface ForensicInvoiceLine {
  code: string;
  description: string;
  quantity: number;
  unit: "hour" | "day" | "each";
  unitCents: number;
  amountCents: number;
  passThrough: boolean;
}

export interface ForensicInvoice {
  lines: ForensicInvoiceLine[];
  /** Lines that count toward the minimum charge (everything but pass-through). */
  chargeableSubtotalCents: number;
  subtotalExGstCents: number;
  gstCents: number;
  totalIncGstCents: number;
  gstRatePercent: number;
  currency: "AUD" | "NZD";
  termsDays: number;
}

export const TIP_FEE_DESCRIPTION =
  "Tip and disposal fees, passed through at cost as charged by the Council";

/**
 * The one validation gate (review round 1, RA-8967). Every number that can
 * reach money passes through one of these before any arithmetic, and the
 * result is checked again at the end. Nothing is rounded to make bad input fit.
 */
const MAX_COUNT = 10_000;
/**
 * $1,000,000. No forensic rate or tip fee comes near it. Together with
 * MAX_COUNT and the visit limits it keeps every line below 2^53; the subtotal
 * limit is checked before GST is multiplied, so that stays exact too.
 */
const MAX_INPUT_CENTS = 100_000_000;

/**
 * numerator / denominator rounded half-up, on whole numbers only. Money is
 * never multiplied by a decimal fraction (review round 2).
 */
function divideHalfUp(numerator: number, denominator: number): number {
  const remainder = numerator % denominator;
  const quotient = (numerator - remainder) / denominator;
  return remainder * 2 >= denominator ? quotient + 1 : quotient;
}

function safeCents(name: string, value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > MAX_INPUT_CENTS
  ) {
    throw new Error(`${name} must be whole cents from 0 to ${MAX_INPUT_CENTS}`);
  }
  return value;
}

/** A whole number of items or days. */
function wholeCount(name: string, value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_COUNT) {
    throw new Error(`${name} must be a whole number from 0 to ${MAX_COUNT}`);
  }
  return value;
}

/** Hours in quarter-hour steps, so cents never need rounding. */
function quarterHours(name: string, value: unknown): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > FORENSIC_MAX_HOURS_PER_VISIT ||
    !Number.isInteger(value * 4)
  ) {
    throw new Error(
      `${name} must be hours in quarter-hour steps from 0 to ${FORENSIC_MAX_HOURS_PER_VISIT}`,
    );
  }
  return value;
}

function safeAmount(name: string, value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${name} is not a safe whole-cent amount`);
  }
  return value;
}

/** Weekday of an ISO calendar date, or null when it is not a real date. */
function weekdayOf(iso: unknown): number | null {
  if (typeof iso !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const d = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== iso) return null;
  return d.getUTCDay();
}

function validateVisit(v: ForensicVisit): void {
  const day = weekdayOf(v.date);
  if (day === null) throw new Error(`Visit date ${String(v.date)} is not a real date (YYYY-MM-DD)`);
  if (v.dayType === "saturday") {
    if (day !== 6) throw new Error(`Visit ${v.date} is not a Saturday`);
  } else if (v.dayType === "weekday") {
    if (day < 1 || day > 5) {
      throw new Error(`Visit ${v.date} is not a weekday; Sunday has no rate yet`);
    }
  } else {
    throw new Error("Visit dayType must be weekday or saturday");
  }
}

function validateRates(rates: ForensicRateCard): void {
  for (const [key, value] of Object.entries(rates)) safeCents(`rate ${key}`, value);
}

export function buildForensicInvoice(input: ForensicInvoiceInput): ForensicInvoice {
  const rates: ForensicRateCard = { ...DEFAULT_FORENSIC_RATES, ...input.rates };
  validateRates(rates);
  if (input.country !== undefined && input.country !== "AU" && input.country !== "NZ") {
    throw new Error("country must be AU or NZ");
  }
  const termsDays = input.termsDays ?? FORENSIC_DEFAULT_TERMS_DAYS;
  if (!Number.isInteger(termsDays) || termsDays < 1 || termsDays > 365) {
    throw new Error("termsDays must be a whole number from 1 to 365");
  }
  const lines: ForensicInvoiceLine[] = [];
  const add = (
    code: string,
    description: string,
    quantity: number,
    unit: ForensicInvoiceLine["unit"],
    unitCents: number,
    passThrough = false,
  ) => {
    if (quantity <= 0) return;
    lines.push({
      code,
      description,
      quantity,
      unit,
      unitCents,
      // quantity is whole or in quarter hours, so quantity * 4 is a whole number.
      amountCents: safeAmount(`line ${code}`, divideHalfUp(quantity * 4 * unitCents, 4)),
      passThrough,
    });
  };

  let callOutHours = 0;
  let weekdayHours = 0;
  let saturdayHours = 0;
  if (input.visits.length > FORENSIC_MAX_VISITS) {
    throw new Error(`An invoice cannot hold more than ${FORENSIC_MAX_VISITS} visits`);
  }
  for (const v of input.visits) {
    validateVisit(v);
    const worked = quarterHours("hoursWorked", v.hoursWorked);
    const billed = Math.max(FORENSIC_MIN_LABOUR_HOURS, worked);
    if (v.dayType === "saturday") saturdayHours += billed;
    else weekdayHours += billed;
    callOutHours += quarterHours("afterHoursCallOutHours", v.afterHoursCallOutHours ?? 0);
  }

  add("CALL_OUT", "After-hours biohazard call-out", callOutHours, "hour", rates.afterHoursCallOutPerHourCents);
  add("CHEMICALS", "Chemicals", wholeCount("chemicalsQty", input.chemicalsQty ?? 0), "each", rates.chemicalsCents);
  add("FOGGER", "Fogger", wholeCount("foggerQty", input.foggerQty ?? 0), "each", rates.foggerCents);
  add("OZONE", "Ozone treatment", wholeCount("ozoneQty", input.ozoneQty ?? 0), "each", rates.ozoneCents);
  add("AFD_HIRE", "Air filtration device hire", wholeCount("afdDays", input.afdDays), "day", rates.afdDailyCents);
  add("AFD_FILTER", "Air filtration device filter", wholeCount("afdFilterQty", input.afdFilterQty), "each", rates.afdFilterCents);
  add("DEHUMIDIFIER_HIRE", "Dehumidifier hire", wholeCount("dehumidifierDays", input.dehumidifierDays), "day", rates.dehumidifierDailyCents);
  add("MATERIALS", "Materials", wholeCount("materialsQty", input.materialsQty ?? 0), "each", rates.materialsCents);
  add("LABOUR_WEEKDAY", "Labour, weekday", weekdayHours, "hour", rates.labourWeekdayPerHourCents);
  add("LABOUR_SATURDAY", "Labour, Saturday", saturdayHours, "hour", rates.labourSaturdayPerHourCents);

  let chargeable = safeAmount(
    "chargeable subtotal",
    lines.reduce((sum, l) => sum + l.amountCents, 0),
  );
  if (chargeable < FORENSIC_MINIMUM_CHARGE_CENTS) {
    const gap = FORENSIC_MINIMUM_CHARGE_CENTS - chargeable;
    lines.push({
      code: "MINIMUM_CHARGE_ADJUSTMENT",
      description: "Minimum charge adjustment",
      quantity: 1,
      unit: "each",
      unitCents: gap,
      amountCents: gap,
      passThrough: false,
    });
    chargeable = FORENSIC_MINIMUM_CHARGE_CENTS;
  }

  const tip = safeCents("tipFeeCents", input.tipFeeCents ?? 0);
  if (tip > 0) {
    lines.push({
      code: "TIP_FEE",
      description: TIP_FEE_DESCRIPTION,
      quantity: 1,
      unit: "each",
      unitCents: tip,
      amountCents: tip,
      passThrough: true,
    });
  }

  const gst = getGstTreatment(input.country ?? "AU");
  const subtotal = safeAmount("subtotal", chargeable + tip);
  if (subtotal > FORENSIC_MAX_SUBTOTAL_CENTS) {
    throw new Error("Invoice subtotal ex GST cannot exceed $10,000,000");
  }
  const gstCents = safeAmount("GST", divideHalfUp(subtotal * gst.ratePercent, 100));
  const totalIncGstCents = safeAmount("total", subtotal + gstCents);
  return {
    lines,
    chargeableSubtotalCents: chargeable,
    subtotalExGstCents: subtotal,
    gstCents,
    totalIncGstCents,
    gstRatePercent: gst.ratePercent,
    currency: gst.currency,
    termsDays,
  };
}
