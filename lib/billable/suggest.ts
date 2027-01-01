/**
 * Suggested billable items for a job: labour hours from the site visits and
 * equipment hire days per unit, priced at the business's own rates.
 *
 * Suggestions only. Nothing here writes an invoice or a quote: the owner or
 * manager reviews each line and chooses to add it. A line whose rate is not
 * set on the price list comes back with no price (`unitPriceCents: null`),
 * never at $0, so a missing rate is visible rather than silently free.
 *
 * Money is whole cents; GST comes from lib/gst-rules.ts.
 */
import { dollarsToCents, lineSubtotalCents } from "@/lib/invoices/calc";
import { getGstTreatment, type Country } from "@/lib/gst-rules";
import type { EffectivePricing } from "@/lib/pricing/effective-pricing";
import {
  EQUIPMENT_RATE_FIELD,
  EQUIPMENT_TYPE_LABEL,
  isBillableEquipmentType,
  type BillableEquipmentType,
} from "./equipment-types";
import {
  hireDays,
  labourDayType,
  visitLabourHours,
  type LabourDayType,
} from "./hire-days";

export interface BillableVisitInput {
  visitNumber: number;
  arrivedAt: Date | null;
  departedAt: Date | null;
}

export interface BillableUnitInput {
  id: string;
  equipmentType: string;
  unitLabel: string;
  placedAt: Date;
  removedAt: Date | null;
}

export type PricingRates = Partial<
  Pick<
    EffectivePricing,
    | "qualifiedTechnicianNormalHours"
    | "qualifiedTechnicianSaturday"
    | "qualifiedTechnicianSunday"
    | (typeof EQUIPMENT_RATE_FIELD)[BillableEquipmentType]
  >
>;

export interface SuggestedLine {
  /** Stable key so the screen can tell which suggestions were added. */
  key: string;
  category: "Labour" | "Equipment";
  description: string;
  quantity: number;
  unit: "hours" | "days";
  /** Ex-GST price per unit in cents; null when the rate is not set. */
  unitPriceCents: number | null;
  gstRatePercent: number;
  /** Ex-GST line amount in cents; null when the rate is not set. */
  subtotalCents: number | null;
}

export interface SuggestionSkip {
  reason: "visit_times_missing" | "unknown_equipment_type";
  detail: string;
}

export interface BillableSuggestions {
  lines: SuggestedLine[];
  skipped: SuggestionSkip[];
  /** Units still on site, counted to the as-at date. */
  unitsStillOnSite: number;
}

const LABOUR_RATE_FIELD: Record<LabourDayType, keyof PricingRates> = {
  weekday: "qualifiedTechnicianNormalHours",
  saturday: "qualifiedTechnicianSaturday",
  sunday: "qualifiedTechnicianSunday",
};

const LABOUR_LABEL: Record<LabourDayType, string> = {
  weekday: "weekday",
  saturday: "Saturday",
  sunday: "Sunday",
};

function rateCents(pricing: PricingRates | null, field: keyof PricingRates): number | null {
  const value = pricing?.[field];
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return dollarsToCents(value);
}

function lineAmount(quantity: number, unitPriceCents: number | null): number | null {
  if (unitPriceCents === null) return null;
  // The invoice's own line rule, so the suggestion and the saved line agree.
  return lineSubtotalCents(quantity, unitPriceCents);
}

export function buildBillableSuggestions(input: {
  visits: BillableVisitInput[];
  units: BillableUnitInput[];
  pricing: PricingRates | null;
  country: Country;
  timeZone: string;
  asAt: Date;
}): BillableSuggestions {
  const gst = getGstTreatment(input.country).ratePercent;
  const lines: SuggestedLine[] = [];
  const skipped: SuggestionSkip[] = [];

  // Labour: one line per day type, hours summed across visits.
  const hoursByDay = new Map<LabourDayType, { hours: number; visits: number[] }>();
  for (const v of [...input.visits].sort((a, b) => a.visitNumber - b.visitNumber)) {
    const hours = visitLabourHours(v.arrivedAt, v.departedAt);
    if (hours === null || !v.arrivedAt) {
      skipped.push({
        reason: "visit_times_missing",
        detail: `Visit ${v.visitNumber} has no usable arrival and departure time`,
      });
      continue;
    }
    const day = labourDayType(v.arrivedAt, input.timeZone);
    const entry = hoursByDay.get(day) ?? { hours: 0, visits: [] };
    entry.hours += hours;
    entry.visits.push(v.visitNumber);
    hoursByDay.set(day, entry);
  }
  for (const day of ["weekday", "saturday", "sunday"] as const) {
    const entry = hoursByDay.get(day);
    if (!entry) continue;
    const price = rateCents(input.pricing, LABOUR_RATE_FIELD[day]);
    const visitsLabel =
      entry.visits.length === 1 ? `visit ${entry.visits[0]}` : `visits ${entry.visits.join(", ")}`;
    lines.push({
      key: `labour:${day}`,
      category: "Labour",
      description: `Labour, ${LABOUR_LABEL[day]} (${visitsLabel})`,
      quantity: entry.hours,
      unit: "hours",
      unitPriceCents: price,
      gstRatePercent: gst,
      subtotalCents: lineAmount(entry.hours, price),
    });
  }

  // Equipment: one line per type, days summed across that type's units.
  const daysByType = new Map<BillableEquipmentType, { days: number; units: string[] }>();
  let stillOnSite = 0;
  for (const u of input.units) {
    if (!isBillableEquipmentType(u.equipmentType)) {
      skipped.push({
        reason: "unknown_equipment_type",
        detail: `Unit ${u.unitLabel} has an equipment type the price list does not cover`,
      });
      continue;
    }
    if (u.removedAt === null) stillOnSite += 1;
    const days = hireDays(u.placedAt, u.removedAt, input.asAt, input.timeZone);
    if (days === 0) continue;
    const entry = daysByType.get(u.equipmentType) ?? { days: 0, units: [] };
    entry.days += days;
    entry.units.push(u.unitLabel);
    daysByType.set(u.equipmentType, entry);
  }
  for (const [type, entry] of daysByType) {
    const price = rateCents(input.pricing, EQUIPMENT_RATE_FIELD[type] as keyof PricingRates);
    const count = entry.units.length;
    lines.push({
      key: `equipment:${type}`,
      category: "Equipment",
      description: `${EQUIPMENT_TYPE_LABEL[type]} hire, ${count} unit${count === 1 ? "" : "s"} (${entry.units.join(", ")})`,
      quantity: entry.days,
      unit: "days",
      unitPriceCents: price,
      gstRatePercent: gst,
      subtotalCents: lineAmount(entry.days, price),
    });
  }

  return { lines, skipped, unitsStillOnSite: stillOnSite };
}
