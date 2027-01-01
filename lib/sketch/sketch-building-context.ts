/**
 * Job building facts used by the floor-plan studio (WHS gate, jurisdiction).
 *
 * Platform audit I-3: the selection panel's asbestos gate must receive a
 * *known* build year when the job has one. Passing nothing makes
 * `evaluateWhsGate` treat the year as unknown (conservative). Passing a
 * post-ban year lets post-2004 AU homes skip false asbestos prompts on ACM
 * materials while still blocking when photo/voice AI raises ACM.
 *
 * Callers normalize through here so `null`, `undefined`, strings and NaN
 * never leak inconsistent semantics into the gate.
 */

import type { AsbestosJurisdiction } from "@/lib/compliance/asbestos-era";
import { detectCountry } from "@/lib/state-detection";

const MIN_PLAUSIBLE_YEAR = 1800;
const MAX_PLAUSIBLE_YEAR = new Date().getFullYear() + 2;

/**
 * A finite, plausible calendar year for WHS, or `undefined` when the job has
 * no usable year (unknown → gate stays conservative).
 */
export function normalizePropertyYearBuilt(
  value: unknown,
): number | undefined {
  if (value == null) return undefined;
  const year =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim() !== ""
        ? Number(value.trim())
        : Number.NaN;
  if (!Number.isFinite(year)) return undefined;
  const rounded = Math.trunc(year);
  if (rounded < MIN_PLAUSIBLE_YEAR || rounded > MAX_PLAUSIBLE_YEAR) {
    return undefined;
  }
  return rounded;
}

/** WHS jurisdiction from sketch country toggle / job hint. */
export function asbestosJurisdictionFromSketchCountry(
  country: "AU" | "NZ" | null | undefined,
): AsbestosJurisdiction {
  return country === "NZ" ? "NZ" : "AU";
}

/** Short label for the floor-plan selection panel (field trust + I-3). */
export function formatSketchBuildingContextLabel(
  propertyYearBuilt: number | undefined,
  jurisdiction: AsbestosJurisdiction,
): string {
  const yearLabel =
    propertyYearBuilt != null
      ? `Built ${propertyYearBuilt}`
      : "Build year not recorded";
  const rules =
    jurisdiction === "NZ" ? "NZ building-era rules" : "AU building-era rules";
  return `${yearLabel} · ${rules}`;
}

/**
 * Default country for a new sketch session before saved floors load.
 * Falls back to AU when the postcode does not resolve (conservative for WHS).
 */
export function initialSketchCountryFromPostcode(
  postcode: string | null | undefined,
): "AU" | "NZ" {
  if (!postcode?.trim()) return "AU";
  return detectCountry(postcode.trim()) === "NZ" ? "NZ" : "AU";
}

export interface ReportPrefillBuildingSlice {
  propertyYearBuilt?: number | null;
  propertyPostcode?: string | null;
  propertyCountry?: string | null;
}

/** JSON body from GET /api/inspections/[id]/report-prefill (subset). */
export interface SketchReportPrefillApiBody {
  fields?: {
    buildingAge?: unknown;
    propertyPostcode?: string | null;
  };
  lawJurisdiction?: string | null;
}

/**
 * Year + country from a raw inspection slice (unit tests, server mappers).
 */
export function buildingContextFromInspectionSlice(
  payload: ReportPrefillBuildingSlice | null | undefined,
): {
  propertyYearBuilt?: number;
  country?: "AU" | "NZ";
} {
  if (!payload) return {};
  const propertyYearBuilt = normalizePropertyYearBuilt(
    payload.propertyYearBuilt,
  );
  let country: "AU" | "NZ" | undefined;
  const pc = payload.propertyPostcode?.trim();
  if (pc) {
    const fromPostcode = detectCountry(pc);
    if (fromPostcode) country = fromPostcode;
  }
  const declared = payload.propertyCountry?.trim().toUpperCase();
  if (declared === "NZ" || declared === "NEW ZEALAND") country = "NZ";
  else if (declared === "AU" || declared === "AUSTRALIA") country = "AU";
  return {
    ...(propertyYearBuilt != null ? { propertyYearBuilt } : {}),
    ...(country ? { country } : {}),
  };
}

/**
 * Year + country hints from GET …/report-prefill (report form field names).
 * Returns only normalized values; never throws.
 */
export function buildingContextFromSketchReportPrefillApi(
  data: SketchReportPrefillApiBody | null | undefined,
): {
  propertyYearBuilt?: number;
  country?: "AU" | "NZ";
} {
  if (!data) return {};
  const propertyYearBuilt = normalizePropertyYearBuilt(
    data.fields?.buildingAge,
  );
  const fromSlice = buildingContextFromInspectionSlice({
    propertyPostcode: data.fields?.propertyPostcode ?? null,
    propertyCountry:
      data.lawJurisdiction === "NZ"
        ? "NZ"
        : data.lawJurisdiction === "AU"
          ? "AU"
          : null,
  });
  return {
    ...(propertyYearBuilt != null
      ? { propertyYearBuilt }
      : fromSlice.propertyYearBuilt != null
        ? { propertyYearBuilt: fromSlice.propertyYearBuilt }
        : {}),
    ...(fromSlice.country ? { country: fromSlice.country } : {}),
  };
}