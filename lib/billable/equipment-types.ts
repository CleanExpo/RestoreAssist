/**
 * Equipment a technician can place on a job unit by unit, and the business
 * price-list field that prices a day of it.
 *
 * The rate itself is never stored here: it is read from the business's own
 * pricing through `resolveEffectivePricing` (lib/pricing/effective-pricing.ts),
 * the one owner of a contractor's rates. A type whose rate is not set is
 * suggested with no price, never at $0.
 */
import type { EffectivePricing } from "@/lib/pricing/effective-pricing";

export const BILLABLE_EQUIPMENT_TYPES = [
  "AIR_MOVER_AXIAL",
  "AIR_MOVER_CENTRIFUGAL",
  "DEHUMIDIFIER_LGR",
  "DEHUMIDIFIER_DESICCANT",
  "AIR_FILTRATION_DEVICE",
  "INJECTION_DRYING_SYSTEM",
  "NEGATIVE_AIR_MACHINE",
  "HEPA_VACUUM",
] as const;

export type BillableEquipmentType = (typeof BILLABLE_EQUIPMENT_TYPES)[number];

export const EQUIPMENT_TYPE_LABEL: Record<BillableEquipmentType, string> = {
  AIR_MOVER_AXIAL: "Air mover (axial)",
  AIR_MOVER_CENTRIFUGAL: "Air mover (centrifugal)",
  DEHUMIDIFIER_LGR: "Dehumidifier (LGR)",
  DEHUMIDIFIER_DESICCANT: "Dehumidifier (desiccant)",
  AIR_FILTRATION_DEVICE: "Air filtration device",
  INJECTION_DRYING_SYSTEM: "Injection drying system",
  NEGATIVE_AIR_MACHINE: "Negative air machine",
  HEPA_VACUUM: "HEPA vacuum",
};

/** The daily-rate field on the business's price list for each type. */
export const EQUIPMENT_RATE_FIELD: Record<
  BillableEquipmentType,
  keyof EffectivePricing
> = {
  AIR_MOVER_AXIAL: "airMoverAxialDailyRate",
  AIR_MOVER_CENTRIFUGAL: "airMoverCentrifugalDailyRate",
  DEHUMIDIFIER_LGR: "dehumidifierLGRDailyRate",
  DEHUMIDIFIER_DESICCANT: "dehumidifierDesiccantDailyRate",
  AIR_FILTRATION_DEVICE: "afdUnitLargeDailyRate",
  INJECTION_DRYING_SYSTEM: "injectionDryingSystemDailyRate",
  NEGATIVE_AIR_MACHINE: "negativeAirMachineDailyRate",
  HEPA_VACUUM: "hepaVacuumDailyRate",
};

export function isBillableEquipmentType(
  value: unknown,
): value is BillableEquipmentType {
  return (
    typeof value === "string" &&
    (BILLABLE_EQUIPMENT_TYPES as readonly string[]).includes(value)
  );
}
