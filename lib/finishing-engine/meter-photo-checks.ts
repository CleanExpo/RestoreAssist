/**
 * Finishing Engine meter-photo checks, run on the tech's phone BEFORE a
 * meter-photo reading is saved, so a missing field is fixed on site instead of
 * found in the office.
 *
 * Question ids come from the Finishing Engine question bank (skills-library
 * `finishing-engine`, question-bank-v0, element type moisture_reading_photo).
 * Clause references live in that bank, not here. Only checks that can be
 * settled from the extracted fields are run; checks that need the image
 * itself (meter type, placement, timestamp, GPS) are left to the bank's
 * model-based checks.
 */

import type { MeterReadingResult } from "@/lib/vision/meter-prompts";

/** MoistureReading.unit values (prisma/schema.prisma, RA-1141). */
export type MoistureRecordUnit = "PERCENT_MC" | "WME" | "RH";

/**
 * Map the vision route's unit onto the stored record unit. "unknown" stays
 * null: a guessed unit is worse than an honest gap.
 */
export function meterUnitToRecordUnit(
  unit: MeterReadingResult["readingUnit"] | string | null | undefined,
): MoistureRecordUnit | null {
  switch (unit) {
    case "%":
      return "PERCENT_MC";
    case "WME":
      return "WME";
    case "RH":
      return "RH";
    default:
      return null;
  }
}

/** Display name for a recognised meter brand; null when unrecognised. */
export function meterBrandToVendor(
  brand: MeterReadingResult["brand"] | null | undefined,
): string | null {
  switch (brand) {
    case "delmhorst":
      return "Delmhorst";
    case "protimeter":
      return "Protimeter";
    case "tramex":
      return "Tramex";
    default:
      return null;
  }
}

export interface MeterPhotoCheckInput {
  confidence?: "high" | "medium" | "low" | null;
  rawText?: string | null;
  deviceVendor?: string | null;
  deviceModel?: string | null;
  /** The value the vision model read off the screen. */
  extractedValue: number | null;
  /** The stored unit, already mapped by meterUnitToRecordUnit. */
  recordUnit: MoistureRecordUnit | null;
  /** What the tech has in the form right now. */
  enteredValue: string;
  material: string;
}

export interface MeterPhotoCheck {
  questionId: "PHO-01" | "PHO-02" | "PHO-03" | "PHO-04" | "PHO-07" | "PHO-10";
  passed: boolean;
  /** What to do on site when the check fails. */
  fix: string;
}

const blank = (s: string | null | undefined) => !s || s.trim().length === 0;

/**
 * Pure: every deterministic meter-photo check, passed or not. The confirm form
 * shows the failed ones as "before you save" items.
 */
export function meterPhotoChecks(input: MeterPhotoCheckInput): MeterPhotoCheck[] {
  const entered = Number.parseFloat(input.enteredValue);
  const hasEntered = Number.isFinite(entered);

  return [
    {
      questionId: "PHO-01",
      passed: input.confidence !== "low" && !blank(input.rawText),
      fix: "Retake the photo square-on, out of direct sun, with the whole screen in frame.",
    },
    {
      questionId: "PHO-02",
      passed: !blank(input.deviceVendor) || !blank(input.deviceModel),
      fix: "Make or model not read. Retake with the meter's brand label in frame.",
    },
    {
      questionId: "PHO-03",
      passed: input.extractedValue !== null,
      fix: "No reading read off the screen. Retake, or type the reading in.",
    },
    {
      questionId: "PHO-04",
      passed: input.recordUnit !== null,
      fix: "Units not read. Retake with the unit (%, WME or RH) visible on the screen.",
    },
    {
      questionId: "PHO-07",
      passed: !blank(input.material),
      fix: "Enter the material the reading was taken on.",
    },
    {
      questionId: "PHO-10",
      // Only judged when both values exist; a missing extracted value is PHO-03.
      passed:
        input.extractedValue === null ||
        !hasEntered ||
        Math.abs(entered - input.extractedValue) < 0.05,
      fix: "The value entered differs from the value on the meter photo. Check it before saving.",
    },
  ];
}
