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
 * Default rates are RA-8967's ex-GST price list. RA-8967 moves them into
 * CompanyPricingConfig; until then callers may pass `rates`.
 */
import { getGstTreatment, type Country } from "@/lib/gst-rules";

export const FORENSIC_MIN_LABOUR_HOURS = 4;
export const FORENSIC_MINIMUM_CHARGE_CENTS = 250_000;
export const FORENSIC_DEFAULT_TERMS_DAYS = 14;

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
  termsDays: number;
}

export const TIP_FEE_DESCRIPTION =
  "Tip and disposal fees, passed through at cost as charged by the Council";

function nonNegative(name: string, value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${name} must be zero or more`);
  }
  return value;
}

function wholeCents(name: string, value: number): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${name} must be whole cents, zero or more`);
  }
  return value;
}

export function buildForensicInvoice(input: ForensicInvoiceInput): ForensicInvoice {
  const rates: ForensicRateCard = { ...DEFAULT_FORENSIC_RATES, ...input.rates };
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
      amountCents: Math.round(quantity * unitCents),
      passThrough,
    });
  };

  let callOutHours = 0;
  let weekdayHours = 0;
  let saturdayHours = 0;
  for (const v of input.visits) {
    const worked = nonNegative("hoursWorked", v.hoursWorked);
    const billed = Math.max(FORENSIC_MIN_LABOUR_HOURS, worked);
    if (v.dayType === "saturday") saturdayHours += billed;
    else weekdayHours += billed;
    callOutHours += nonNegative("afterHoursCallOutHours", v.afterHoursCallOutHours ?? 0);
  }

  add("CALL_OUT", "After-hours biohazard call-out", callOutHours, "hour", rates.afterHoursCallOutPerHourCents);
  add("CHEMICALS", "Chemicals", nonNegative("chemicalsQty", input.chemicalsQty ?? 0), "each", rates.chemicalsCents);
  add("FOGGER", "Fogger", nonNegative("foggerQty", input.foggerQty ?? 0), "each", rates.foggerCents);
  add("OZONE", "Ozone treatment", nonNegative("ozoneQty", input.ozoneQty ?? 0), "each", rates.ozoneCents);
  add("AFD_HIRE", "Air filtration device hire", nonNegative("afdDays", input.afdDays), "day", rates.afdDailyCents);
  add("AFD_FILTER", "Air filtration device filter", nonNegative("afdFilterQty", input.afdFilterQty), "each", rates.afdFilterCents);
  add("DEHUMIDIFIER_HIRE", "Dehumidifier hire", nonNegative("dehumidifierDays", input.dehumidifierDays), "day", rates.dehumidifierDailyCents);
  add("MATERIALS", "Materials", nonNegative("materialsQty", input.materialsQty ?? 0), "each", rates.materialsCents);
  add("LABOUR_WEEKDAY", "Labour, weekday", weekdayHours, "hour", rates.labourWeekdayPerHourCents);
  add("LABOUR_SATURDAY", "Labour, Saturday", saturdayHours, "hour", rates.labourSaturdayPerHourCents);

  let chargeable = lines.reduce((sum, l) => sum + l.amountCents, 0);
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

  const tip = wholeCents("tipFeeCents", input.tipFeeCents ?? 0);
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
  const subtotal = chargeable + tip;
  const gstCents = Math.round(subtotal * gst.rate);
  return {
    lines,
    chargeableSubtotalCents: chargeable,
    subtotalExGstCents: subtotal,
    gstCents,
    totalIncGstCents: subtotal + gstCents,
    gstRatePercent: gst.ratePercent,
    termsDays: input.termsDays ?? FORENSIC_DEFAULT_TERMS_DAYS,
  };
}
