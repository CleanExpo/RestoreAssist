/**
 * NIR Cost Estimation Engine
 *
 * Calculates restoration costs from scope items using the company's saved
 * pricing configuration as the primary rate source. Falls back to NRPG
 * midpoints when no config exists.
 *
 * Rate hierarchy (highest priority first):
 *   1. Company's CompanyPricingConfig (client-set, NRPG-validated at save time)
 *   2. NRPG midpoint — (min + max) / 2 from nrpg-rate-ranges.ts
 *
 * Every estimate item reports its NRPG compliance status so the adjuster
 * and insurer can verify rates are within national guidelines.
 *
 * Unit conventions (Australian):
 *   Area     — m²  (not sq ft)
 *   Currency — AUD (not USD)
 *   Rates    — as per NRPG_RATE_RANGES units ($/hr, $/day, $/m², $)
 */

import {
  blockedPricing,
  blockedRates,
  TOTAL_NOT_AVAILABLE_NOTE,
  type BlockedLineFields,
  type BlockedPricing,
  type BlockedRate,
} from "@/lib/pricing/blocked-line";
import { prisma } from "@/lib/prisma";
import {
  resolveEffectivePricing,
  type EffectivePricing,
} from "@/lib/pricing/effective-pricing";
import { resolveReportPricing } from "@/lib/pricing/report-pricing";
import {
  NRPG_RATE_RANGES,
  validateRateInRange,
} from "@/lib/nrpg-rate-ranges";
import Decimal from "decimal.js";
import { defaultDescription, lineTotal, NO_RATE_PREFIX, plainUnit } from "@/lib/estimate-lines";

// ─── TYPES ────────────────────────────────────────────────────────────────────

export interface CostEstimateItem {
  scopeItemId?: string;
  category: "Labour" | "Equipment" | "Materials" | "Other";
  description: string;
  quantity: number;
  unit: string;
  rate: number;
  subtotal: number;
  /** The NRPG rate field this item maps to, if one exists */
  nrpgField: string | null;
  /** Whether this item's rate falls within NRPG guidelines */
  nrpgCompliant: boolean;
  /** Where the rate came from ("none" = no rate configured for this item type) */
  rateSource: "company-config" | "nrpg-midpoint" | "none";
  costDatabaseId?: string;
  isEstimated: boolean;
  /**
   * Set when the scope item isn't priced: its type has no rate in the
   * catalog, its quantity isn't one, or other lines price its work. The line is
   * still emitted (at $0, description prefixed NO_RATE_PREFIX) so a required
   * scope item is never dropped silently (RA-7708).
   */
  warning?: "NO_RATE_CONFIGURED" | "INVALID_QUANTITY" | "COUNTED_IN_ANOTHER_LINE";
}

/**
 * RA-8281 (B2): a line whose price-list rate the contractor has not set. It
 * is shown with "Rate not set" and the field to set. It has
 * no rate and no amount, and it blocks the estimate's total.
 */
export interface BlockedCostEstimateItem
  extends Omit<CostEstimateItem, "rate" | "subtotal" | "rateSource" | "warning">,
    BlockedLineFields {
  rate: null;
  subtotal: null;
  rateSource: "none";
}

export { NO_RATE_PREFIX };

/**
 * A rate outside its NRPG range. It names the field and the contractor's own
 * rate; it never carries the range figures (RA-8281, founder rule
 * 2026-11-12).
 */
export interface NRPGViolation {
  scopeItemDescription: string;
  nrpgField: string;
  rate: number;
  label: string;
}

export interface CostEstimateResult {
  items: CostEstimateItem[];
  subtotal: number;
  contingency: number;
  contingencyPercentage: number;
  total: number;
  currency: "AUD";
  breakdown: {
    equipment: number;
    labour: number;
    materials: number;
    other: number;
  };
  /** true if all items with NRPG fields are within their ranges */
  nrpgCompliant: boolean;
  /** Any items whose rates fall outside NRPG guidelines */
  nrpgViolations: NRPGViolation[];
  /** Where rates were sourced from for this estimate */
  pricingSource: "company-config" | "nrpg-midpoint" | "mixed";
}

/**
 * RA-8281 (B2): an estimate with at least one line whose rate is not set.
 * Every line is listed; the blocked ones carry no rate and no amount, and no
 * subtotal, contingency or total is given. It is never saved.
 */
export interface BlockedCostEstimate {
  status: "blocked";
  items: Array<CostEstimateItem | BlockedCostEstimateItem>;
  subtotal: null;
  contingency: null;
  total: null;
  totalNote: typeof TOTAL_NOT_AVAILABLE_NOTE;
  /** Every unset price-list field a line needed, once each. */
  missing: BlockedRate[];
  currency: "AUD";
}

/** True when no line has a price: each has no rate, or there are none. */
export function nothingPriced({ items }: Pick<CostEstimateResult, "items">): boolean {
  return items.every((item) => item.warning);
}

/** True for a line the contractor's price list cannot price yet. */
export function isBlockedEstimateItem(
  item: CostEstimateItem | BlockedCostEstimateItem,
): item is BlockedCostEstimateItem {
  return item.rate === null;
}

/** A blocked estimate in the shared blocked-pricing shape every screen shows. */
export function blockedEstimatePricing(
  estimate: BlockedCostEstimate,
): BlockedPricing {
  return blockedPricing(
    estimate.items.map((item) =>
      isBlockedEstimateItem(item)
        ? {
            description: item.description,
            quantity: item.quantity,
            unit: item.unit,
            rate: null,
            subtotal: null,
            pricingStatus: item.pricingStatus,
            rateField: item.rateField,
            pricingNote: item.pricingNote,
          }
        : {
            description: item.description,
            quantity: item.quantity,
            unit: item.unit,
            rate: item.rate,
            subtotal: item.subtotal,
            pricingStatus: "priced" as const,
          },
    ),
    estimate.missing,
  );
}

/** Subset of CompanyPricingConfig fields used by the estimation engine */
/** RA-8281: a rate is null until the contractor sets it; null never prices at $0. */
export interface CompanyPricingRates {
  masterQualifiedNormalHours: number | null;
  qualifiedTechnicianNormalHours: number | null;
  labourerNormalHours: number | null;
  airMoverAxialDailyRate: number | null;
  airMoverCentrifugalDailyRate: number | null;
  dehumidifierLGRDailyRate: number | null;
  dehumidifierDesiccantDailyRate: number | null;
  afdUnitLargeDailyRate: number | null;
  extractionTruckMountedHourlyRate: number | null;
  extractionElectricHourlyRate: number | null;
  injectionDryingSystemDailyRate: number | null;
  antimicrobialTreatmentRate: number | null;
  mouldRemediationTreatmentRate: number | null;
  biohazardTreatmentRate: number | null;
  administrationFee: number | null;
  callOutFee: number | null;
  thermalCameraUseCostPerAssessment: number | null;
}

// ─── SCOPE → NRPG MAPPING ────────────────────────────────────────────────────

/**
 * Maps each scope item type to:
 *   - nrpgField   — the CompanyPricingConfig / NRPG_RATE_RANGES key (null = market rate)
 *   - defaultRate — NRPG midpoint in AUD (used when no company config exists)
 *   - unit        — Australian unit for this item type
 *   - category    — cost category for breakdown
 *
 * Items with nrpgField: null are market composites (e.g. per-m² labour rates
 * that bundle labour + overhead). They are NRPG-aware in spirit but don't
 * map to a single rate field — they are flagged as nrpgCompliant: true by
 * convention since no single NRPG boundary governs them.
 */
interface ScopeItemNRPGConfig {
  nrpgField: keyof CompanyPricingRates | null;
  defaultRate: number;
  unit: string;
  category: CostEstimateItem["category"];
}

const SCOPE_ITEM_NRPG_CONFIG: Record<string, ScopeItemNRPGConfig> = {
  // ── Equipment (daily rental) ───────────────────────────────────────────────
  install_dehumidification: {
    nrpgField: "dehumidifierLGRDailyRate",
    defaultRate: midpoint("dehumidifierLGRDailyRate"),
    unit: "day",
    category: "Equipment",
  },
  install_air_movers: {
    nrpgField: "airMoverAxialDailyRate",
    defaultRate: midpoint("airMoverAxialDailyRate"),
    unit: "day",
    category: "Equipment",
  },
  desiccant_dehumidifier: {
    nrpgField: "dehumidifierDesiccantDailyRate",
    defaultRate: midpoint("dehumidifierDesiccantDailyRate"),
    unit: "day",
    category: "Equipment",
  },
  dry_out_structure: {
    nrpgField: "injectionDryingSystemDailyRate",
    defaultRate: midpoint("injectionDryingSystemDailyRate"),
    unit: "day",
    category: "Equipment",
  },

  // ── Labour (hourly extraction) ─────────────────────────────────────────────
  extract_standing_water: {
    nrpgField: "extractionElectricHourlyRate",
    defaultRate: midpoint("extractionElectricHourlyRate"),
    unit: "hr",
    category: "Labour",
  },
  extract_standing_water_truck: {
    nrpgField: "extractionTruckMountedHourlyRate",
    defaultRate: midpoint("extractionTruckMountedHourlyRate"),
    unit: "hr",
    category: "Labour",
  },

  // ── Labour (per m² composites — no single NRPG field, AUD midpoints) ───────
  remove_carpet: {
    nrpgField: null, // composite: labourer rate × ~0.25hr/m² + disposal
    defaultRate: 22, // AUD/m² — mid-market AU rate
    unit: "m²",
    category: "Labour",
  },
  demolish_drywall: {
    nrpgField: null, // composite: labourer rate × ~0.3hr/m² + disposal
    defaultRate: 28, // AUD/m²
    unit: "m²",
    category: "Labour",
  },
  containment_setup: {
    nrpgField: null, // composite: labourer hours + materials (poly sheeting etc.)
    defaultRate: 350, // AUD/job — mid-market for standard containment
    unit: "job",
    category: "Labour",
  },

  // ── Materials (per m² chemical treatment) ─────────────────────────────────
  apply_antimicrobial: {
    nrpgField: "antimicrobialTreatmentRate",
    defaultRate: midpoint("antimicrobialTreatmentRate"),
    unit: "m²",
    category: "Materials",
  },
  sanitize_materials: {
    nrpgField: "antimicrobialTreatmentRate",
    defaultRate: midpoint("antimicrobialTreatmentRate"),
    unit: "m²",
    category: "Materials",
  },
  mould_treatment: {
    nrpgField: "mouldRemediationTreatmentRate",
    defaultRate: midpoint("mouldRemediationTreatmentRate"),
    unit: "m²",
    category: "Materials",
  },
  biohazard_treatment: {
    nrpgField: "biohazardTreatmentRate",
    defaultRate: midpoint("biohazardTreatmentRate"),
    unit: "m²",
    category: "Materials",
  },
  ppe_required: {
    nrpgField: null, // consumable — included in NRPG labour rate by convention
    defaultRate: 100, // AUD/job
    unit: "job",
    category: "Materials",
  },

  // ── Fees ──────────────────────────────────────────────────────────────────
  administration_fee: {
    nrpgField: "administrationFee",
    defaultRate: midpoint("administrationFee"),
    unit: "$",
    category: "Other",
  },
  call_out_fee: {
    nrpgField: "callOutFee",
    defaultRate: midpoint("callOutFee"),
    unit: "$",
    category: "Other",
  },
  thermal_camera_assessment: {
    nrpgField: "thermalCameraUseCostPerAssessment",
    defaultRate: midpoint("thermalCameraUseCostPerAssessment"),
    unit: "assessment",
    category: "Other",
  },

  // ── Third-party testing (no NRPG boundary — external provider costs) ───────
  // Australian English: mould_testing (scope engine emits this item type)
  mould_testing: {
    nrpgField: null,
    defaultRate: 300,
    unit: "test",
    category: "Other",
  },
  /** @deprecated Use mould_testing. Kept temporarily for any legacy records. */
  mold_testing: {
    nrpgField: null,
    defaultRate: 300,
    unit: "test",
    category: "Other",
  },
  asbestos_assessment: {
    nrpgField: null,
    defaultRate: 450,
    unit: "assessment",
    category: "Other",
  },
  lead_assessment: {
    nrpgField: null,
    defaultRate: 375,
    unit: "assessment",
    category: "Other",
  },
};

/**
 * Item types written by other scope sources, mapped onto the catalog keys
 * above. Only aliases whose meaning is unambiguous are listed; anything else
 * becomes an explicit "No rate configured" line (RA-7708).
 *
 * Sources: equipment-calculator route (air_mover, lgr_dehumidifier) and the
 * IICRC checklist templates in lib/iicrc-checklists.ts.
 */
const SCOPE_ITEM_TYPE_ALIASES: Record<string, string> = {
  air_mover: "install_air_movers",
  deploy_air_movers: "install_air_movers",
  lgr_dehumidifier: "install_dehumidification",
  antimicrobial_treatment: "apply_antimicrobial",
  containment_poly: "containment_setup",
  containment_erect: "containment_setup",
  ppe_deploy: "ppe_required",
};

/** Resolve a scope item type to its SCOPE_ITEM_NRPG_CONFIG key, if any. */
export function resolveScopeItemType(itemType: string): string {
  return SCOPE_ITEM_TYPE_ALIASES[itemType] ?? itemType;
}

/** Return the midpoint of an NRPG range. Used for fallback default rates. */
function midpoint(field: keyof typeof NRPG_RATE_RANGES): number {
  const r = NRPG_RATE_RANGES[field];
  return Math.round(((r.min + r.max) / 2) * 100) / 100;
}

// ─── MAIN ESTIMATION FUNCTION ─────────────────────────────────────────────────

interface ScopeItemInput {
  /** The saved item, which its line then names. */
  id?: string;
  itemType: string;
  description: string;
  quantity?: number | null;
  unit?: string | null;
  specification?: string | null;
  justification?: string | null;
  /** The room it is for, if it names one. */
  areaId?: string | null;
  roomId?: string | null;
  sketchRoomId?: string | null;
}

/** Another way of doing the same job, priced at a rate of its own. */
const SAME_WORK: Record<string, string> = {
  desiccant_dehumidifier: "install_dehumidification",
  extract_standing_water_truck: "extract_standing_water",
};

/** The work an item is for, whichever name and machine it was added under. */
export function workOf(itemType: string): string {
  const type = resolveScopeItemType(itemType);
  return SAME_WORK[type] ?? type;
}

/**
 * Whether anybody has said how much of it there is. The checklists write "1 job"
 * or nothing at all for work that is charged by the metre, hour or day.
 */
export function isMeasured({ itemType, quantity, unit }: Pick<ScopeItemInput, "itemType" | "quantity" | "unit">): boolean {
  const config = SCOPE_ITEM_NRPG_CONFIG[resolveScopeItemType(itemType)];
  if (!config || COUNTED.has(plainUnit(config.unit))) return true;
  return quantity != null && !(quantity === 1 && plainUnit(unit ?? "") === "job");
}

const placeOf = (item: ScopeItemInput) => item.sketchRoomId ?? item.areaId ?? item.roomId ?? null;

/**
 * Whether other items already price this one's work: a checklist asks for air
 * movers, and the equipment calculator has since said how many. Two that were
 * both measured are two pieces of work.
 */
function countedElsewhere(item: ScopeItemInput, index: number, all: ScopeItemInput[]): boolean {
  if (isMeasured(item)) return false;
  const [work, place] = [workOf(item.itemType), placeOf(item)];
  return all.some((other, i) => {
    if (i === index || workOf(other.itemType) !== work) return false;
    if (!hasRateFor(other) || !(other.quantity == null || other.quantity > 0)) return false;
    const otherPlace = placeOf(other);
    return (isMeasured(other) || i < index) && (!place || !otherPlace || place === otherPlace);
  });
}

/**
 * Estimate costs for scope items.
 *
 * @param scopeItems   — scope items produced by nir-scope-determination.ts
 * @param region       — AU state code (e.g. 'QLD') for future regional adjustments
 * @param pricingRates — company's saved pricing config; if omitted, fetched by userId or falls back to NRPG midpoints
 * @param userId       — fetches company pricing config from DB when pricingRates not provided
 */
export async function estimateCosts(
  scopeItems: ScopeItemInput[],
  region?: string | null,
  pricingRates?: CompanyPricingRates | null,
  userId?: string | null,
): Promise<CostEstimateResult | BlockedCostEstimate> {
  // ── Load company pricing config ──────────────────────────────────────────
  let rates: CompanyPricingRates | null = pricingRates ?? null;

  if (!rates && userId) {
    rates = await fetchCompanyRates(userId);
  }

  const pricingSourceTracker = new Set<"company-config" | "nrpg-midpoint">();

  // ── Build estimate items ──────────────────────────────────────────────────
  // Every scope item yields a line; unknown types get a $0 warning line.
  const built: Array<CostEstimateItem | BlockedCostEstimateItem> = [];
  // Scope items that were actually priced, with their catalog item type.
  const pricedScopeItems: ScopeItemInput[] = [];
  const unpricedTypes: string[] = [];

  for (const [index, scopeItem] of scopeItems.entries()) {
    const unpriced = notPriced(scopeItem, countedElsewhere(scopeItem, index, scopeItems));
    if (unpriced) {
      built.push(unpriced);
      continue;
    }
    const item = buildEstimateItem(scopeItem, rates, pricingSourceTracker);
    built.push(item);
    if (isBlockedEstimateItem(item)) continue;
    if (item.warning) {
      unpricedTypes.push(scopeItem.itemType);
    } else if (item.quantity > 0) {
      pricedScopeItems.push({
        ...scopeItem,
        itemType: resolveScopeItemType(scopeItem.itemType),
      });
    }
  }

  if (unpricedTypes.length > 0) {
    console.warn(
      `[NIR Cost] ${unpricedTypes.length} scope item(s) have no configured rate:`,
      unpricedTypes,
    );
  }

  // RA-8281 (B2): one blocked line blocks the whole estimate. No subtotal,
  // contingency or total is worked out from the lines that could be priced.
  const blockedItems = built.filter(isBlockedEstimateItem);
  if (blockedItems.length > 0) {
    const missing = new Map<string, BlockedRate>();
    for (const b of blockedItems) {
      if (!missing.has(b.rateField)) {
        missing.set(b.rateField, {
          field: b.rateField,
          note: b.pricingNote,
        });
      }
    }
    return {
      status: "blocked",
      items: built,
      subtotal: null,
      contingency: null,
      total: null,
      totalNote: TOTAL_NOT_AVAILABLE_NOTE,
      missing: [...missing.values()],
      currency: "AUD",
    };
  }
  const items = built as CostEstimateItem[];

  // ── Aggregate ─────────────────────────────────────────────────────────────
  const subtotalDec = items.reduce(
    (s, i) => s.plus(i.subtotal),
    new Decimal(0),
  );
  const subtotal = subtotalDec.toNumber();

  const breakdown = {
    equipment: items
      .filter((i) => i.category === "Equipment")
      .reduce((s, i) => s + i.subtotal, 0),
    labour: items
      .filter((i) => i.category === "Labour")
      .reduce((s, i) => s + i.subtotal, 0),
    materials: items
      .filter((i) => i.category === "Materials")
      .reduce((s, i) => s + i.subtotal, 0),
    other: items
      .filter((i) => i.category === "Other")
      .reduce((s, i) => s + i.subtotal, 0),
  };

  // Contingency is one job-level amount, computed from priced items only.
  // It is persisted as its own line by buildEstimateLines, never spread
  // across the other lines (RA-7708).
  const contingencyPercentage =
    calculateContingencyPercentage(pricedScopeItems);
  const contingencyDec = subtotalDec
    .mul(contingencyPercentage)
    .div(100)
    .toDecimalPlaces(2, Decimal.ROUND_HALF_UP);
  const contingency = contingencyDec.toNumber();
  const total = subtotalDec.plus(contingencyDec).toNumber();

  // ── NRPG compliance rollup ────────────────────────────────────────────────
  const nrpgViolations: NRPGViolation[] = items
    .filter((i) => !i.nrpgCompliant && i.nrpgField)
    .map((i) => ({
      scopeItemDescription: i.description,
      nrpgField: i.nrpgField!,
      rate: i.rate,
      label: NRPG_RATE_RANGES[i.nrpgField!]?.label ?? i.nrpgField!,
    }));

  const nrpgCompliant = nrpgViolations.length === 0;

  const sources = Array.from(pricingSourceTracker);
  const pricingSource: CostEstimateResult["pricingSource"] =
    sources.length === 2 ? "mixed" : (sources[0] ?? "nrpg-midpoint");

  return {
    items,
    subtotal,
    contingency,
    contingencyPercentage,
    total,
    currency: "AUD",
    breakdown,
    nrpgCompliant,
    nrpgViolations,
    pricingSource,
  };
}

// ─── ITEM BUILDER ─────────────────────────────────────────────────────────────

/** The $0 line of an item that other lines price, or whose quantity isn't one. */
function notPriced(scopeItem: ScopeItemInput, elsewhere: boolean): CostEstimateItem | null {
  const { quantity } = scopeItem;
  const invalid = quantity != null && !(Number.isFinite(quantity) && quantity >= 0);
  if (!invalid && !elsewhere) return null;
  const words = scopeItem.description || defaultDescription(scopeItem.itemType);
  const config = SCOPE_ITEM_NRPG_CONFIG[resolveScopeItemType(scopeItem.itemType)];
  return {
    scopeItemId: scopeItem.id,
    category: config?.category ?? "Other",
    description: invalid ? `Quantity to check: ${words}` : `Counted in another line: ${words}`,
    // What was written down, in its own unit. The usual amount is in the rate's.
    quantity: invalid ? 0 : (quantity ?? quantityPriced(scopeItem)),
    unit: (quantity == null && config?.unit) || scopeItem.unit || "item",
    rate: 0,
    subtotal: 0,
    nrpgField: null,
    nrpgCompliant: true,
    rateSource: "none",
    isEstimated: true,
    warning: invalid ? "INVALID_QUANTITY" : "COUNTED_IN_ANOTHER_LINE",
  };
}

function buildEstimateItem(
  scopeItem: ScopeItemInput,
  rates: CompanyPricingRates | null,
  pricingSourceTracker: Set<"company-config" | "nrpg-midpoint">,
): CostEstimateItem | BlockedCostEstimateItem {
  const config =
    SCOPE_ITEM_NRPG_CONFIG[resolveScopeItemType(scopeItem.itemType)];
  // RA-8281: the contractor has a price list, so their own rate is the only
  // rate. An unset one blocks the estimate, whatever the item is counted in.
  const [unset] = rates && config?.nrpgField ? blockedRates(rates, [config.nrpgField]) : [];

  if (!config || (!unset && !hasRateFor(scopeItem))) {
    // No rate for this item type, or none for what it is counted in: emit an
    // explicit $0 warning line so the required item stays visible on the
    // estimate (RA-7708).
    const description =
      scopeItem.description || defaultDescription(scopeItem.itemType);
    return {
      scopeItemId: scopeItem.id,
      category: config?.category ?? "Other",
      description: `${NO_RATE_PREFIX}: ${description}`,
      quantity: quantityPriced(scopeItem),
      unit: scopeItem.unit || "item",
      rate: 0,
      subtotal: 0,
      nrpgField: null,
      nrpgCompliant: true,
      rateSource: "none",
      isEstimated: true,
      warning: "NO_RATE_CONFIGURED",
    };
  }

  // ── Determine rate ───────────────────────────────────────────────────────
  let rate: number;
  let rateSource: "company-config" | "nrpg-midpoint";

  if (rates && config.nrpgField) {
    // An unset rate is never replaced by an NRPG midpoint or $0: the line is
    // shown blocked (B2). It carries no national range figure.
    if (unset) {
      return {
        scopeItemId: scopeItem.id,
        category: config.category,
        description: lineWords(scopeItem),
        quantity: resolveQuantity(scopeItem, config),
        unit: config.unit,
        rate: null,
        subtotal: null,
        nrpgField: config.nrpgField,
        nrpgCompliant: true,
        rateSource: "none",
        isEstimated: true,
        pricingStatus: "rate_not_set",
        rateField: unset.field,
        pricingNote: unset.note,
      };
    }
    rate = rates[config.nrpgField] as number;
    rateSource = "company-config";
  } else {
    rate = config.defaultRate;
    rateSource = "nrpg-midpoint";
  }

  pricingSourceTracker.add(rateSource);

  // ── Determine quantity ──────────────────────────────────────────────────
  const quantity = resolveQuantity(scopeItem, config);

  // ── NRPG compliance check ────────────────────────────────────────────────
  // RA-8281: the range is read to check the rate only. The item records the
  // yes or no, never the range figures.
  let nrpgCompliant = true;

  if (config.nrpgField) {
    const validation = validateRateInRange(config.nrpgField, rate);
    if (validation) nrpgCompliant = validation.valid;
  }
  // Items with nrpgField: null are market composites — compliant by convention

  return {
    scopeItemId: scopeItem.id,
    category: config.category,
    description: lineWords(scopeItem),
    quantity,
    unit: config.unit,
    rate,
    subtotal: lineTotal(quantity, rate),
    nrpgField: config.nrpgField,
    nrpgCompliant,
    rateSource,
    isEstimated: true,
  };
}

/** What is counted rather than measured: a rate for one job is a rate for one of these. */
const COUNTED = new Set(["job", "item", "each", "ea", "unit", "visit", "assessment", "test", "$", "set", "kit", "system", "lot", "fee"]);

/**
 * Whether there is a rate for this item in what it is counted in. Five hours
 * can't be charged at a rate for a day, nor four rolls at one for a square
 * metre. An item without a quantity goes at its type's usual one, so its unit
 * only matters when it says the item is hired by other time. "1 job", as the
 * checklists write work nobody has measured, goes at the usual amount too. A
 * number of machines is hired for the usual number of days. A number of kits
 * isn't priced: that is a number of something else.
 */
export function hasRateFor(item: Pick<ScopeItemInput, "itemType" | "quantity" | "unit">): boolean {
  const config = SCOPE_ITEM_NRPG_CONFIG[resolveScopeItemType(item.itemType)];
  if (!config) return false;
  if (isMachineCount(item)) return true;
  const [rated, asked] = [config.unit, item.unit || config.unit].map((unit) => {
    const name = plainUnit(unit);
    return COUNTED.has(name) ? "one" : name;
  });
  if (rated === asked || (item.quantity === 1 && plainUnit(item.unit ?? "") === "job")) return true;
  const time = (unit: string) => unit === "hr" || unit === "day";
  return item.quantity == null && !(time(rated) && time(asked));
}

/** Hire is charged for this many days when nobody has said how many. */
const USUAL_HIRE_DAYS = 5;

/**
 * Whether a hired item's quantity is how many machines there are, and not how
 * many days they are charged for. The equipment calculator writes "4 unit/day"
 * for four machines, and the checklists ask for "units". "4 unit days" has
 * the days in it already.
 */
function isMachineCount({ itemType, quantity, unit }: Pick<ScopeItemInput, "itemType" | "quantity" | "unit">): boolean {
  const config = SCOPE_ITEM_NRPG_CONFIG[resolveScopeItemType(itemType)];
  return (
    config?.category === "Equipment" && config.unit === "day" && quantity != null &&
    /^(units?|machines?)( ?\/ ?days?)?\.?$/i.test((unit ?? "").trim().replace(/\s+/g, " "))
  );
}

/** The line's words, with the machines and days behind its quantity. */
function lineWords(item: Pick<ScopeItemInput, "itemType" | "description" | "quantity" | "unit">): string {
  const words = item.description || defaultDescription(item.itemType);
  if (!isMachineCount(item) || !item.quantity) return words;
  return `${words} (${item.quantity} ${item.quantity === 1 ? "machine" : "machines"} × ${USUAL_HIRE_DAYS} days)`;
}

/** The quantity an item is priced at: its own, or the usual one for its type. */
function quantityPriced(item: Pick<ScopeItemInput, "itemType" | "quantity" | "unit">): number {
  const config = SCOPE_ITEM_NRPG_CONFIG[resolveScopeItemType(item.itemType)];
  if (config) return resolveQuantity(item, config);
  return item.quantity != null && item.quantity >= 0 ? item.quantity : 1;
}

function resolveQuantity(
  scopeItem: Pick<ScopeItemInput, "itemType" | "quantity" | "unit">,
  config: ScopeItemNRPGConfig,
): number {
  // If a quantity is already set on the scope item, honour it. None at all is
  // a quantity too: hire set to 0 days isn't charged at the usual five.
  // A checklist's "1 job" of hire is not one day of it: nobody has measured it.
  if (scopeItem.quantity != null && scopeItem.quantity >= 0 && isMeasured(scopeItem)) {
    return isMachineCount(scopeItem) ? scopeItem.quantity * USUAL_HIRE_DAYS : scopeItem.quantity;
  }

  // Default quantities by unit type
  switch (config.unit) {
    case "day":
      // Equipment defaults: 5 days (Class 2), adjustable in scope determination
      return USUAL_HIRE_DAYS;
    case "hr":
      // Labour hourly defaults: 2hr extraction minimum
      return 2;
    case "m²":
      // Area items: quantity should come from scope determination
      // 1 m² is a safe minimum to avoid $0 line items
      return 1;
    default:
      return 1;
  }
}

// ─── PRICING CONFIG FETCH ─────────────────────────────────────────────────────

async function fetchCompanyRates(
  userId: string,
): Promise<CompanyPricingRates | null> {
  try {
    const config = await resolveEffectivePricing(prisma, userId);
    return config ? toCompanyRates(config) : null;
  } catch (err) {
    console.error("[NIR Cost] Failed to fetch company pricing config:", err);
    return null;
  }
}

/** Only the fields CompanyPricingRates needs. */
function toCompanyRates(config: EffectivePricing): CompanyPricingRates {
  return {
    masterQualifiedNormalHours: config.masterQualifiedNormalHours,
    qualifiedTechnicianNormalHours: config.qualifiedTechnicianNormalHours,
    labourerNormalHours: config.labourerNormalHours,
    airMoverAxialDailyRate: config.airMoverAxialDailyRate,
    airMoverCentrifugalDailyRate: config.airMoverCentrifugalDailyRate,
    dehumidifierLGRDailyRate: config.dehumidifierLGRDailyRate,
    dehumidifierDesiccantDailyRate: config.dehumidifierDesiccantDailyRate,
    afdUnitLargeDailyRate: config.afdUnitLargeDailyRate,
    extractionTruckMountedHourlyRate: config.extractionTruckMountedHourlyRate,
    extractionElectricHourlyRate: config.extractionElectricHourlyRate,
    injectionDryingSystemDailyRate: config.injectionDryingSystemDailyRate,
    antimicrobialTreatmentRate: config.antimicrobialTreatmentRate,
    mouldRemediationTreatmentRate: config.mouldRemediationTreatmentRate,
    biohazardTreatmentRate: config.biohazardTreatmentRate,
    administrationFee: config.administrationFee,
    callOutFee: config.callOutFee,
    thermalCameraUseCostPerAssessment: config.thermalCameraUseCostPerAssessment,
  };
}

/**
 * RA-7893 — the rates an inspection is priced at: the business it belongs
 * to, by the same rule as a report's documents (resolveReportPricing). An
 * invited member's inspection is priced at the organisation's rates, then
 * its owner's legacy rates, never the member's own. `rates: null` means the
 * business has no saved pricing, so estimateCosts uses NRPG midpoints.
 * `ok: false` means the inspection's business cannot be proven: price nothing.
 */
export async function resolveInspectionRates(
  creatorId: string,
  inspectionCreatedAt: Date,
): Promise<{ ok: true; rates: CompanyPricingRates | null } | { ok: false }> {
  const own = await resolveEffectivePricing(prisma, creatorId);
  const pricing = await resolveReportPricing(
    creatorId,
    own,
    inspectionCreatedAt,
  );
  if (!pricing.ok) return { ok: false };
  return {
    ok: true,
    rates: pricing.pricingConfig ? toCompanyRates(pricing.pricingConfig) : null,
  };
}

// ─── CONTINGENCY ──────────────────────────────────────────────────────────────

function calculateContingencyPercentage(scopeItems: ScopeItemInput[]): number {
  // Base: 10%
  let pct = 10;

  // +2% for Cat 2/3 contamination (higher complexity and disposal risk)
  const hasCat2Or3 = scopeItems.some(
    (item) =>
      item.justification?.includes("Category 2") ||
      item.justification?.includes("Category 3"),
  );
  if (hasCat2Or3) pct += 2;

  // +2% for specialty testing items (asbestos, mould, lead — unpredictable scope)
  const hasSpecialty = scopeItems.some(
    (item) =>
      item.itemType?.includes("mold") ||
      item.itemType?.includes("mould") ||
      item.itemType?.includes("asbestos") ||
      item.itemType?.includes("lead"),
  );
  if (hasSpecialty) pct += 2;

  // +1% for large area jobs (>50 m² — coordination and access complexity).
  // Several kinds of work are done on the same floor, so the area is that of
  // the kind that covers the most of it, not all of them added up.
  const areas = new Map<string, number>();
  for (const { itemType, quantity } of scopeItems) {
    if (SCOPE_ITEM_NRPG_CONFIG[itemType]?.unit !== "m²") continue;
    areas.set(itemType, (areas.get(itemType) ?? 0) + (quantity ?? 0));
  }
  if (Math.max(0, ...areas.values()) > 50) pct += 1;

  return Math.min(15, pct);
}

// ─── NRPG VALIDATION HELPER (public) ─────────────────────────────────────────

/**
 * Validate a full set of pricing rates against NRPG boundaries.
 * Used by the pricing-config route before saving — also callable directly.
 *
 * @returns Array of violations (empty = all compliant)
 */
export function validatePricingConfigNRPG(
  rates: Partial<CompanyPricingRates>,
): NRPGViolation[] {
  const violations: NRPGViolation[] = [];

  for (const [field, value] of Object.entries(rates)) {
    if (typeof value !== "number") continue;
    const result = validateRateInRange(field, value);
    if (result && !result.valid) {
      violations.push({
        scopeItemDescription: result.label,
        nrpgField: field,
        rate: value,
        label: result.label,
      });
    }
  }

  return violations;
}
