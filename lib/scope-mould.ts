/**
 * RA-864 — scope-mould.ts
 *
 * Deterministic scope generation for mould remediation jobs following
 * IICRC S520:2024. Each returned item carries its S520 clause reference,
 * quantity, unit, and — where mappable — the unit cost from the company
 * pricing config.
 *
 * Driving factors:
 *   - contaminationClass — S520:2024 §4.2 contamination classification
 *     drives containment + filtration intensity.
 *   - affectedAreaM2     — quantity scaling for area-based items.
 *   - estimatedDays      — drives daily-rated equipment (air scrubber).
 *   - hvacInvolved       — Class 4 (concealed / HVAC) always, but HVAC
 *     presence can also upgrade lower classes to include NADCA inspection.
 *   - pricingConfig      — unit-rate source where a mapping exists.
 */

import { CompanyPricingRates } from "./nir-cost-estimation";
import type { ScopeItemDraft } from "./scope-fire";

// ─── TYPES ────────────────────────────────────────────────────────────────────

/** IICRC S520:2024 §4.2 — Contamination classification */
export type ContaminationClass = 1 | 2 | 3 | 4;

// ─── S520 CLAUSE REFS ────────────────────────────────────────────────────────

const S520_CLASSIFICATION = "S520:2024 §4.2";
const S520_CONTAINMENT = "S520:2024 §5.3";
const S520_HEPA_FILTRATION = "S520:2024 §6.1";
const S520_CLEARANCE = "S520:2024 §7.2";

/** NADCA ACR 2021 is the industry standard for HVAC inspection + cleaning. */
const NADCA_HVAC = "NADCA ACR:2021 §5";

// ─── SCOPE GENERATION ────────────────────────────────────────────────────────

/**
 * Generate required scope items for a mould remediation job.
 *
 * Class 1 (<1 m²) — minimal: HEPA vacuum + antimicrobial wipe.
 * Class 2 (1-10 m²) — adds containment and air scrubber.
 * Class 3 (>10 m²) — full negative-air containment + clearance testing.
 * Class 4 (HVAC / concealed) — Class 3 scope + NADCA HVAC inspection.
 */
export function generateMouldScope(params: {
  contaminationClass: ContaminationClass;
  affectedAreaM2: number;
  estimatedDays: number;
  hvacInvolved: boolean;
  pricingConfig: CompanyPricingRates;
}): ScopeItemDraft[] {
  const {
    contaminationClass,
    affectedAreaM2,
    estimatedDays,
    hvacInvolved,
    pricingConfig,
  } = params;
  const items: ScopeItemDraft[] = [];

  // Area used for scope quantities. Guard against non-positive values.
  const area = Math.max(0, affectedAreaM2);
  const days = Math.max(0, estimatedDays);

  // ── Class 1 baseline (always present for Class ≥ 1) ────────────────────
  items.push({
    itemType: "hepa_vacuum",
    description: "HEPA vacuum contaminated surfaces",
    justification:
      "HEPA vacuuming removes settled spores and fine particulate per IICRC S520:2024 §6.1 (HEPA filtration).",
    iicrcReference: S520_HEPA_FILTRATION,
    quantity: area,
    unit: "m²",
    isRequired: true,
  });

  items.push({
    itemType: "antimicrobial_wipe",
    description: "Antimicrobial wipe-down",
    justification:
      "Apply EPA-registered antimicrobial to remediated surfaces to inhibit regrowth (S520:2024 §4.2 Class control measures).",
    iicrcReference: S520_CLASSIFICATION,
    quantity: area,
    unit: "m²",
    unitCostAud: pricingConfig.mouldRemediationTreatmentRate ?? undefined,
    rateField: "mouldRemediationTreatmentRate",
    isRequired: true,
  });

  // ── Class 2+ adds containment + air scrubbing ───────────────────────────
  if (contaminationClass >= 2) {
    items.push({
      itemType: "containment_setup",
      description:
        contaminationClass >= 3
          ? "Full negative-pressure containment"
          : "Critical barrier containment",
      justification:
        contaminationClass >= 3
          ? "Class 3 (>10 m²) requires full containment under negative pressure to prevent cross-contamination during remediation (S520:2024 §5.3)."
          : "Class 2 (1-10 m²) requires critical barriers to isolate the work area (S520:2024 §5.3).",
      iicrcReference: S520_CONTAINMENT,
      quantity: 1,
      unit: "job",
      isRequired: true,
    });

    items.push({
      itemType: "hepa_air_scrubber",
      description: "HEPA air scrubber",
      justification:
        "Continuous HEPA air filtration during remediation maintains containment integrity and captures airborne spores per IICRC S520:2024 §6.1.",
      iicrcReference: S520_HEPA_FILTRATION,
      quantity: days,
      unit: "day",
      unitCostAud: pricingConfig.afdUnitLargeDailyRate ?? undefined,
      rateField: "afdUnitLargeDailyRate",
      isRequired: true,
    });

    // Clearance testing is mandatory from Class 2 up — PRV verifies the
    // remediated environment before the client re-enters.
    items.push({
      itemType: "clearance_testing",
      description: "Post-remediation clearance testing",
      justification:
        "Independent visual inspection + air sampling verifies remediation success before re-occupancy per IICRC S520:2024 §7.2.",
      iicrcReference: S520_CLEARANCE,
      quantity: 1,
      unit: "job",
      isRequired: true,
    });
  }

  // ── Class 3 adds negative-air machine + worker decontamination ─────────
  if (contaminationClass >= 3) {
    items.push({
      itemType: "negative_air_machine",
      description: "Negative air machine",
      justification:
        "Negative air machine maintains pressure differential across containment during Class 3 remediation (S520:2024 §5.3 + §6.1).",
      iicrcReference: S520_CONTAINMENT,
      quantity: days,
      unit: "day",
      unitCostAud: pricingConfig.afdUnitLargeDailyRate ?? undefined,
      rateField: "afdUnitLargeDailyRate",
      isRequired: true,
    });

    items.push({
      itemType: "worker_decon",
      description: "Worker decontamination setup",
      justification:
        "Decontamination chamber between contaminated zone and clean zone limits cross-contamination during Class 3 remediation (S520:2024 §5.3).",
      iicrcReference: S520_CONTAINMENT,
      quantity: 1,
      unit: "job",
      isRequired: true,
    });
  }

  // ── Class 4 OR HVAC-involved — NADCA HVAC inspection ───────────────────
  if (contaminationClass === 4 || hvacInvolved) {
    items.push({
      itemType: "hvac_inspection",
      description: "HVAC inspection and remediation plan (NADCA)",
      justification:
        "Concealed/HVAC contamination requires NADCA ACR:2021 §5 inspection of ductwork, coils and air handlers before remediation can be scoped.",
      iicrcReference: NADCA_HVAC,
      quantity: 1,
      unit: "job",
      isRequired: true,
    });
  }

  return items;
}

// ─── CONDITION-BASED ENTRY POINT (founder ruling 20/12/2026) ─────────────────

/**
 * The mould standard's own framework is CONDITION, not area:
 *   Condition 1 — normal fungal ecology: no remediation scope.
 *   Condition 2 — settled spores / fragments from a nearby growth source:
 *                 clean (HEPA vacuum + damp wipe); nothing is removed.
 *   Condition 3 — actual growth: remove it. Extent (area, HVAC) then sizes the
 *                 containment and filtration, which is what the legacy
 *                 class 1–4 tiers in generateMouldScope() really measure.
 *
 * Area alone never decides whether remediation is needed; it only sizes it.
 */
export type MouldCondition = 1 | 2 | 3;

/** Containment tier for Condition 3 growth, from extent. */
export function containmentTierFromExtent(affectedAreaM2: number, hvacInvolved: boolean): ContaminationClass {
  if (hvacInvolved) return 4;
  if (affectedAreaM2 > 10) return 3;
  if (affectedAreaM2 > 1) return 2;
  return 1;
}

export function generateMouldScopeByCondition(params: {
  condition: MouldCondition;
  affectedAreaM2: number;
  estimatedDays: number;
  hvacInvolved: boolean;
  pricingConfig: CompanyPricingRates;
}): ScopeItemDraft[] {
  const { condition, affectedAreaM2, estimatedDays, hvacInvolved, pricingConfig } = params;
  const area = Math.max(0, affectedAreaM2);

  if (condition === 1) return [];

  if (condition === 2) {
    return [
      {
        itemType: "hepa_vacuum",
        description: "HEPA vacuum surfaces carrying settled spores",
        justification:
          "Condition 2: settled spores and fragments are removed by HEPA vacuuming; no material removal is needed because there is no growth.",
        iicrcReference: S520_HEPA_FILTRATION,
        quantity: area,
        unit: "m²",
        isRequired: true,
      },
      {
        itemType: "damp_wipe_clean",
        description: "Damp-wipe clean of affected surfaces",
        justification:
          "Condition 2: damp wiping after HEPA vacuuming captures the fine particulate a vacuum leaves behind, returning surfaces to normal fungal ecology.",
        iicrcReference: S520_CLASSIFICATION,
        quantity: area,
        unit: "m²",
        isRequired: true,
      },
    ];
  }

  // Condition 3 — actual growth: physical removal, sized by extent.
  return [
    {
      itemType: "mould_physical_removal",
      description: "Physically remove mould growth and contaminated porous materials",
      justification:
        "Condition 3: growth is removed, not just treated; dead mould is still allergenic, so killing it in place does not return the area to normal fungal ecology.",
      iicrcReference: S520_CLASSIFICATION,
      quantity: area,
      unit: "m²",
      unitCostAud: pricingConfig.mouldRemediationTreatmentRate ?? undefined,
      rateField: "mouldRemediationTreatmentRate",
      isRequired: true,
    },
    ...generateMouldScope({
      contaminationClass: containmentTierFromExtent(area, hvacInvolved),
      affectedAreaM2: area,
      estimatedDays,
      hvacInvolved,
      pricingConfig,
    }).filter((i) => i.itemType !== "antimicrobial_wipe"),
  ];
}
