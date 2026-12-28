/**
 * WATER domain plug-in — RA-1717.
 *
 * First concrete domain. Reads an Inspection with its classifications,
 * affected areas, and moisture readings, and produces:
 *
 *   - report  — IICRC S500 grounded sections (situation, evidence,
 *               classification, scope rationale, drying targets)
 *   - scope   — ScopeItem[] from lib/scope-dispatcher (prelims +
 *               water pathway, with IICRC clause refs inline)
 *   - estimate — priced from the contractor's own price list (RA-8281);
 *               an unset rate blocks the total. GST from lib/gst-rules.
 *
 * Output is **rule-based and deterministic** — no AI required for V1.
 * AI prose enhancement is a follow-up wired through the budget guard.
 *
 * Reference: IICRC S500:2021 (Standard for Professional Water Damage
 * Restoration) Categories 1–3, Classes 1–4, dry-standards table.
 */

import { prisma } from "@/lib/prisma";
import { DRYING_READING_SELECT } from "@/lib/drying-goal/evidence";
import { currentReadings, judgeReadings } from "@/lib/moisture/judged-readings";
import { gstForInspection } from "@/lib/assessments/gst";
import { resolveInspectionPriceList } from "@/lib/assessments/inspection-price-list";
import type { CompanyPricingRates } from "@/lib/nir-cost-estimation";
import { estimateFromPriceList } from "../price-list-estimate";
import {
  generateScopeItems,
  type DamageType,
  type WaterCategory,
  type WaterClass,
} from "@/lib/scope-dispatcher";
import {
  getDryStandard,
  referencedSurfaceCount,
} from "@/lib/iicrc-dry-standards";
import type {
  AssessmentReport,
  DomainGenerateInput,
  DomainGenerateResult,
  DomainPlugin,
  ReportSection,
  ScopeCategory,
  QuantifiedScopeItem,
  StandardCitation,
} from "../types";
import { resolveAreaSqm } from "@/lib/units";

// ─── Helpers ─────────────────────────────────────────────────────────────────

function categoryFromClassification(c: {
  category?: string | null;
}): WaterCategory | null {
  // Classification.category is stored as e.g. "1", "2", "3" or "Cat 1".
  const raw = (c.category ?? "").toString().match(/[123]/);
  return raw ? (raw[0] as WaterCategory) : null;
}

function classFromClassification(c: {
  class?: string | null;
}): WaterClass | null {
  // Classification.class — single field, stored as "1"–"4" or "Class 1".
  const raw = (c.class ?? "").toString().match(/[1234]/);
  return raw ? (raw[0] as WaterClass) : null;
}

/**
 * S500 §12.5: drying days expected from class. Class 1 typically 3–5 days,
 * class 4 specialty up to 14+. We use upper-conservative midpoints so
 * the estimate doesn't under-call labour.
 */
function estimatedDaysForClass(c: WaterClass): number {
  switch (c) {
    case "1":
      return 4;
    case "2":
      return 5;
    case "3":
      return 7;
    case "4":
      return 10;
  }
}

function categoryToScopeCategory(itemType: string): ScopeCategory {
  const t = itemType.toLowerCase();
  if (
    t.includes("equipment") ||
    t.includes("dehu") ||
    t.includes("air_mover") ||
    t.includes("hepa") ||
    t.includes("scrubber") ||
    t.includes("extraction")
  ) {
    return "EQUIPMENT";
  }
  if (t.includes("labour") || t.includes("technician") || t.includes("hours")) {
    return "LABOUR";
  }
  if (t.includes("disposal") || t.includes("waste") || t.includes("debris")) {
    return "DISPOSAL";
  }
  if (t.includes("ppe") || t.includes("protective")) return "PROTECTIVE";
  if (t.includes("test") || t.includes("monitor") || t.includes("thermal"))
    return "TESTING";
  if (
    t.includes("admin") ||
    t.includes("call_out") ||
    t.includes("mobilisation")
  ) {
    return "ADMIN";
  }
  return "MATERIALS";
}

interface MoistureSummary {
  wet: number;
  drying: number;
  dry: number;
  /** Its reference is on another meter scale. */
  unresolved: number;
  /** A material with no reference and no guide value. */
  notAssessed: number;
  total: number;
}

export function buildWaterReport(args: {
  propertyAddress: string;
  category: WaterCategory;
  damageClass: WaterClass;
  affectedAreaM2: number;
  estimatedDays: number;
  moistureSummary: MoistureSummary;
  /** Materials with a reference reading from unaffected like material. */
  referenceMaterials: number;
}): { report: AssessmentReport; citations: StandardCitation[] } {
  const cite = (section: string, note?: string): StandardCitation => ({
    standard: "IICRC S500:2021",
    section,
    note,
  });

  const sections: ReportSection[] = [];

  sections.push({
    heading: "Situation",
    body:
      `Inspection of ${args.propertyAddress} identified water-damage of ` +
      `Category ${args.category} (S500 §10.4.1) and Class ${args.damageClass} ` +
      `(S500 §10.4.3) over an affected area of ${args.affectedAreaM2.toFixed(1)} m². ` +
      `The classification drives the scope of works under the IICRC S500 ` +
      `Standard for Professional Water Damage Restoration.`,
    citations: [cite("§10.4.1"), cite("§10.4.3")],
  });

  sections.push({
    heading: "Evidence — moisture mapping",
    body:
      args.moistureSummary.total === 0
        ? `No moisture readings have been logged for this inspection. ` +
          `Take a reference reading on unaffected like material in the ` +
          `same building on entry, then read affected materials at least ` +
          `daily until each is at or below its drying goal.`
        : `${args.moistureSummary.total} moisture points monitored. At their latest reading: ` +
          `${args.moistureSummary.wet} wet, ` +
          `${args.moistureSummary.drying} drying, ` +
          `${args.moistureSummary.dry} at or below their drying goal. ` +
          (args.moistureSummary.unresolved > 0
            ? `${args.moistureSummary.unresolved} can't be compared until a ` +
              `reference reading is taken on the same meter scale. `
            : "") +
          (args.moistureSummary.notAssessed > 0
            ? `${args.moistureSummary.notAssessed} not assessed: the material ` +
              `has no reference reading and no guide value. `
            : "") +
          `Drying continues until every monitored material is at or below ` +
          `its drying goal.`,
    citations: [],
  });

  sections.push({
    heading: "Scope rationale",
    body:
      `Scope items are generated from the IICRC S500 ${args.damageClass}-class ` +
      `pathway. Equipment quantities are ratio-driven, not estimated: ` +
      `air-mover and dehumidifier counts derive from affected area and ` +
      `psychrometric load. Antimicrobial application is included for ` +
      `Category 2/3 events (S500 §10.4.1 / §10.4.1) where biological ` +
      `contamination is presumed.`,
    citations: [cite("§10.4.1"), cite("§10.4.1"), cite("§12.5")],
  });

  sections.push({
    heading: "Estimated duration",
    body:
      `Expected dry-time for Class ${args.damageClass} damage is ` +
      `${args.estimatedDays} days under nominal conditions ` +
      `(ambient ~24 °C / 50% RH). Actual duration is governed by daily ` +
      `psychrometric monitoring.`,
    citations: [cite("§12.5")],
  });

  // Drying goal basis (RA-8508): the reference reading from unaffected like
  // material is the goal; guide values have no cited source and are labelled.
  sections.push({
    heading: "Drying goal basis",
    body:
      `Equipment is removed only when every monitored material has reached ` +
      `its drying goal. ` +
      (args.referenceMaterials > 0
        ? `Drying goals are set from reference readings taken on unaffected ` +
          `like material in the same building (${args.referenceMaterials} ` +
          `material${args.referenceMaterials === 1 ? "" : "s"}). Materials ` +
          `without a reference reading are compared with a starting guide ` +
          `value, which is not a published standard.`
        : `No reference reading from unaffected like material was recorded, ` +
          `so readings are compared with starting guide values, which are ` +
          `not a published standard. Record a reference reading for each ` +
          `affected material to set its drying goal.`),
    citations: [],
  });

  const citations: StandardCitation[] = sections
    .flatMap((s) => s.citations ?? [])
    // Dedupe by section identity.
    .filter(
      (c, i, arr) =>
        arr.findIndex(
          (d) => d.standard === c.standard && d.section === c.section,
        ) === i,
    );

  return { report: { sections }, citations };
}

// ─── Plug-in ─────────────────────────────────────────────────────────────────

export const waterDomain: DomainPlugin = {
  domain: "WATER",
  label: "Water damage (IICRC S500)",

  async generate(input: DomainGenerateInput): Promise<DomainGenerateResult> {
    const start = Date.now();
    try {
      const inspection = await prisma.inspection.findUnique({
        where: { id: input.inspectionId },
        select: {
          id: true,
          userId: true,
          createdAt: true,
          propertyAddress: true,
          classifications: {
            orderBy: { createdAt: "desc" },
            take: 1,
            select: { category: true, class: true },
          },
          affectedAreas: {
            select: { affectedAreaSqm: true, affectedSquareFootage: true },
          },
          moistureReadings: {
            select: DRYING_READING_SELECT,
          },
          dryingGoalRecord: { select: { materialTargets: true } },
        },
      });

      if (!inspection) {
        return {
          ok: false,
          code: "NOT_FOUND",
          message: "Inspection not found",
        };
      }

      const cls = inspection.classifications[0];
      const cat = cls ? categoryFromClassification(cls) : null;
      const dc = cls ? classFromClassification(cls) : null;
      if (!cat || !dc) {
        return {
          ok: false,
          code: "INSUFFICIENT_DATA",
          message:
            "Inspection has no IICRC S500 classification. Capture category (1–3) and class (1–4) before generating.",
        };
      }

      // RA-8281 review: affectedSquareFootage is sq ft. resolveAreaSqm prefers the
      // m2 column and converts a legacy sq-ft-only row once, so a contractor's
      // per-m2 rate is never applied to a square-foot quantity.
      const affectedAreaM2 = inspection.affectedAreas.reduce(
        (sum, a) => sum + resolveAreaSqm(a),
        0,
      );
      const days = estimatedDaysForClass(dc);

      // RA-8281: price only from the contractor's own price list. No
      // default rates: an unset field reads "rate not set".
      const priceList = await resolveInspectionPriceList(inspection);

      // Hand to the existing scope-dispatcher pathway.
      const drafts = generateScopeItems({
        damageType: "WATER" as DamageType,
        affectedAreaM2: Math.max(affectedAreaM2, 1),
        estimatedDays: days,
        pricingConfig: (priceList ?? {}) as CompanyPricingRates,
        waterCategory: cat,
        waterClass: dc,
      });

      const scope: QuantifiedScopeItem[] = drafts.map((d) => ({
        description: d.description,
        category: categoryToScopeCategory(d.itemType),
        quantity: d.quantity ?? 1,
        unit: d.unit ?? "ea",
        // Some prelims items don't carry a clause ref upstream — for audit
        // we fall back to S500 §12.5 (general drying / restoration) so every
        // line on the scope has a defensible standard reference.
        iicrcRef: d.iicrcReference?.trim()
          ? d.iicrcReference
          : "IICRC S500:2021 §12.5",
        notes: d.justification,
      }));

      const gst = await gstForInspection(input.inspectionId);
      const estimate = estimateFromPriceList(
        scope.map((item, i) => ({ ...item, rateField: drafts[i].rateField })),
        priceList,
        gst,
      );

      // Moisture summary: every point's latest reading against its drying goal
      // (reference first, else the guide). A material the guide doesn't know,
      // with no reference, has no goal to judge by, so it is counted apart.
      const judged = judgeReadings(
        inspection.moistureReadings,
        inspection.dryingGoalRecord?.materialTargets,
      );
      const moistureSummary: MoistureSummary = {
        wet: 0, drying: 0, dry: 0, unresolved: 0, notAssessed: 0, total: 0,
      };
      for (const { row, goal, status } of currentReadings(judged)) {
        const surface = row.surfaceType.trim().toLowerCase();
        const known = surface === "other" || getDryStandard(surface).material !== "other";
        moistureSummary.total += 1;
        if (goal!.basis === "guide" && !goal!.otherScale && !known) moistureSummary.notAssessed += 1;
        else moistureSummary[status!] += 1;
      }

      const { report, citations } = buildWaterReport({
        propertyAddress: inspection.propertyAddress,
        category: cat,
        damageClass: dc,
        affectedAreaM2,
        estimatedDays: days,
        moistureSummary,
        referenceMaterials: referencedSurfaceCount(judged.references),
      });

      return {
        ok: true,
        data: {
          report,
          scope: { items: scope },
          estimate,
          citations,
          meta: {
            modelUsed: null,
            latencyMs: Date.now() - start,
            costEstimateUsd: 0,
            workspaceId: input.workspaceId,
          },
        },
      };
    } catch (err) {
      console.error("[assessments.water] generate failed", err);
      return {
        ok: false,
        code: "INTERNAL",
        message: "Water assessment generation failed",
      };
    }
  },
};
