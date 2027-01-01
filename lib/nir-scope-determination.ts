/**
 * NIR Automatic Scope Determination Engine
 *
 * Determines required scope items based on:
 *   - IICRC classification (Category & Class)
 *   - Building code requirements
 *   - Affected areas and surface types
 *   - Water source contamination level
 *
 * Changes from v1:
 *   - Area units corrected: sq ft → m² (Australian metric standard)
 *   - Environmental field names in ScopeDeterminationInput kept as ambientTemperature /
 *     humidityLevel — these mirror the Prisma column names in the EnvironmentalData model
 *     so the submit route can pass inspection.environmentalData directly without mapping.
 *     The report route maps these to ambientTemperatureCelsius / humidityPercent when
 *     constructing NirReportInspectionData (see nir-report-generation.ts).
 *   - standardReference strings replaced with typed clauseRefs[] from nir-standards-mapping
 *   - ScopeItem.clauseRefs[] added for standards traceability through to PDF/Excel
 *   - American spelling corrected: mold_testing → mould_testing
 *   - Implicit any removed from area calculations
 */

import { regulation } from "@/lib/compliance/regulatory-registry";
import { BuildingCodeRequirements } from "./nir-building-codes";
import { S500_FIELD_MAP } from "./nir-standards-mapping";

// ─── OUTPUT TYPES ─────────────────────────────────────────────────────────────

export interface ScopeItem {
  itemType: string;
  description: string;
  justification: string;
  /** @deprecated Use clauseRefs[] for new code. Kept for backward compatibility. */
  standardReference: string;
  /** Typed IICRC clause references — used by PDF generator and verification checklist */
  clauseRefs?: string[];
  quantity?: number;
  /** Area-based items use m² (Australian metric standard) */
  unit?: string;
  specification?: string;
  isRequired: boolean;
}

// ─── INPUT TYPES ──────────────────────────────────────────────────────────────

interface AreaMaterial {
  surfaceType: string;
  moistureLevel: number;
  /** At the job's own goal for it, so it is never removed for being wet. */
  atGoal?: boolean;
  /** Read on a scale the limits below aren't on, with no reference to settle it. */
  unconfirmed?: boolean;
}

export interface ScopeDeterminationInput {
  category: string;
  class: string;
  waterSource: string;
  affectedAreas: Array<{
    roomZoneId: string;
    /** Area in m² — Australian metric standard */
    affectedSquareFootage: number;
    surfaceType?: string;
    moistureLevel?: number;
    /** Every material read in the area. Without any, the single one above counts. */
    materials?: AreaMaterial[];
    /** This area's own water category. Without one, the job's applies. */
    category?: string;
  }>;
  buildingCodeRequirements?: BuildingCodeRequirements;
  buildingCodeTriggers?: {
    triggered: boolean;
    triggers: string[];
    requiredActions: string[];
  };
  /**
   * Environmental conditions — field names mirror the Prisma EnvironmentalData model
   * so the submit route can pass inspection.environmentalData without transformation.
   * Both values should be recorded in metric: °C and % respectively.
   */
  environmentalData?: {
    /** Stored as Prisma column ambientTemperature — interpret as °C (S500 §12.4) */
    ambientTemperature: number;
    /** Stored as Prisma column humidityLevel — percentage 0–100 */
    humidityLevel: number;
  };
}

// ─── CLAUSE REF HELPERS ───────────────────────────────────────────────────────

/** Contamination control and antimicrobial treatment (Category 2/3) */
const CONTAMINATION_CLAUSE = S500_FIELD_MAP.waterCategory.clauseRef; // e.g. "S500:2021 §7.1"

/** Drying equipment (dehumidification + air movers, Class 2+) */
const DRYING_EQUIPMENT_CLAUSE = S500_FIELD_MAP.dryingEquipment.clauseRef;

/** Water extraction — S500 §6 */
const EXTRACTION_CLAUSE = "IICRC S500:2021 §6";

/** Structural drying — S500 §5 */
const STRUCTURAL_DRYING_CLAUSE = "IICRC S500:2021 §5";

/** Drywall demolition / building code — S500 §6 */
const DRYWALL_CLAUSE = "IICRC S500:2021 §6";

type ScopeArea = ScopeDeterminationInput["affectedAreas"][number];

/** Whether a material, as typed, is of one kind. Separators don't matter: "wall_gypsum", "gyp-board". */
type MaterialKind = (name: string) => boolean;
const DRYWALL: MaterialKind = (name) =>
  /dry ?wall|gyprock|plaster|sheet ?rock|\bgib\b/.test(name) ||
  (/gypsum|gyp ?board/.test(name) && !GYPSUM_FLOOR.test(name));
/**
 * Gypsum is also poured and laid under floors, where there is no wall to take down. Only the product's own
 * name says so: "gypsum floor topping", not "gypsum ceiling, ground floor" or "gypsum board over concrete".
 */
const GYPSUM_FLOOR =
  /gyp(?:sum)?(?: based| fibre)* ?(?:board)?(?: floor(?:ing)?)? (?:topping|screed|underlay|concrete|cement|floor(?! level))|(?:poured|screed|underlay\w*) gyp/;
const CARPET: MaterialKind = (name) => /carpet/.test(name);

/** The area's materials of one kind, each with its own moisture level. */
const materialsNamed = (area: ScopeArea, kind: MaterialKind): Array<Partial<AreaMaterial>> => {
  // The agents pass areas on unchecked, so the list may be empty, or not hold materials.
  const listed = Array.isArray(area.materials)
    ? area.materials.filter((m) => typeof m?.surfaceType === "string" && m.surfaceType.trim())
    : [];
  const ofKind = (from: Array<Partial<AreaMaterial>>) =>
    from.filter((m) => typeof m.surfaceType === "string" && kind(m.surfaceType.toLowerCase().replace(/[^a-z0-9]+/g, " ")));
  const named = ofKind(listed);
  // A name alone says what is there, not how wet it is, so the area's own reading counts too.
  return named.some((m) => Number.isFinite(m.moistureLevel)) ? named : [...named, ...ofKind([area])];
};

const areasWith = (areas: ScopeArea[], kind: MaterialKind) =>
  areas.filter((area) => materialsNamed(area, kind).length > 0);

/** That material itself reads above the limit in the area, whatever is beside it. */
const wetIn = (area: ScopeArea, kind: MaterialKind, limit: number) =>
  materialsNamed(area, kind).filter((m) => !m.atGoal && (m.moistureLevel ?? 0) > limit);

// ─── SCOPE DETERMINATION ──────────────────────────────────────────────────────

/**
 * Determine required scope items automatically from IICRC classification inputs.
 *
 * All area quantities are in m² (Australian metric standard).
 * All clauseRefs[] entries are typed from nir-standards-mapping.ts.
 */
export function determineScopeItems(
  input: ScopeDeterminationInput,
): ScopeItem[] {
  const scopeItems: ScopeItem[] = [];

  // Total affected area in m²
  const totalAffectedArea = input.affectedAreas.reduce(
    (sum, area) => sum + area.affectedSquareFootage,
    0,
  );

  // ── Category 2/3: contamination control ────────────────────────────────────

  if (input.category === "2" || input.category === "3") {
    scopeItems.push({
      itemType: "containment_setup",
      description: "Containment Setup",
      justification: `Category ${input.category} water requires containment to prevent cross-contamination per IICRC S500.`,
      standardReference: CONTAMINATION_CLAUSE,
      clauseRefs: [CONTAMINATION_CLAUSE, "IICRC S500:2021 §4.3"],
      isRequired: true,
    });

    scopeItems.push({
      itemType: "ppe_required",
      description: "Personal Protective Equipment (PPE)",
      justification: `Category ${input.category} water requires appropriate PPE for worker safety.`,
      standardReference: CONTAMINATION_CLAUSE,
      clauseRefs: [CONTAMINATION_CLAUSE, "WHS Regulations 2011"],
      isRequired: true,
    });

    scopeItems.push({
      itemType: "apply_antimicrobial",
      description: "Apply Antimicrobial Treatment",
      justification: `Category ${input.category} water requires antimicrobial treatment to prevent microbial growth.`,
      standardReference: CONTAMINATION_CLAUSE,
      clauseRefs: [CONTAMINATION_CLAUSE],
      isRequired: true,
      quantity: totalAffectedArea,
      unit: "m²",
    });
  }

  // ── Class 2/3/4: drying equipment ──────────────────────────────────────────

  if (input.class === "2" || input.class === "3" || input.class === "4") {
    scopeItems.push({
      itemType: "install_dehumidification",
      description: "Install Dehumidification Equipment",
      justification: `Class ${input.class} requires dehumidification equipment per IICRC S500.`,
      standardReference: DRYING_EQUIPMENT_CLAUSE,
      clauseRefs: [DRYING_EQUIPMENT_CLAUSE],
      isRequired: true,
    });

    scopeItems.push({
      itemType: "install_air_movers",
      description: "Install Air Movers",
      justification: `Class ${input.class} requires air movement equipment for effective drying.`,
      standardReference: DRYING_EQUIPMENT_CLAUSE,
      clauseRefs: [DRYING_EQUIPMENT_CLAUSE],
      isRequired: true,
    });
  }

  // ── Extract standing water (always required) ────────────────────────────────

  scopeItems.push({
    itemType: "extract_standing_water",
    description: "Extract Standing Water",
    justification:
      "Standing water must be extracted to begin drying process per IICRC S500.",
    standardReference: EXTRACTION_CLAUSE,
    clauseRefs: [EXTRACTION_CLAUSE],
    isRequired: true,
  });

  // ── Drywall: demolish if high moisture or Cat 2/3 ──────────────────────────

  // Contaminated water condemns it in every area it reached; moisture, only where it's wet.
  const contaminated = (area: ScopeArea) => {
    const own = /^\s*(?:cat(?:egory)?[\s_-]*)?([123])\s*$/i.exec(String(area.category ?? ""))?.[1];
    return ["2", "3"].includes(own ?? input.category);
  };
  const toRemove = (kind: MaterialKind, limit: number) =>
    areasWith(input.affectedAreas, kind).filter(
      (area) => contaminated(area) || wetIn(area, kind, limit).length > 0,
    );
  /**
   * The work in two items where it has to be: what is known to need removing, and
   * what rests only on a figure the limit isn't meant for. Leaving the second out
   * would hide what may well be wet. Its description says the work is conditional,
   * because the description is all a client's copy shows.
   */
  const addRemoval = (
    kind: MaterialKind,
    limit: number,
    item: Omit<ScopeItem, "isRequired" | "quantity" | "unit">,
  ) => {
    const areas = toRemove(kind, limit);
    const unsure = areas.filter(
      (area) => !contaminated(area) && wetIn(area, kind, limit).every((m) => m.unconfirmed),
    );
    const size = (of: ScopeArea[]) => of.reduce((sum, area) => sum + area.affectedSquareFootage, 0);
    const sure = areas.filter((area) => !unsure.includes(area));
    if (sure.length > 0) {
      scopeItems.push({ ...item, isRequired: true, quantity: size(sure), unit: "m²" });
    }
    if (unsure.length > 0) {
      const rooms = unsure
        .map((area) => {
          const m2 = Number(area.affectedSquareFootage);
          return m2 > 0 ? `${area.roomZoneId} (${Number(m2.toFixed(2))} m²)` : area.roomZoneId;
        })
        .join(", ");
      scopeItems.push({
        ...item,
        description: `${item.description} in ${rooms}, only if a reference reading confirms it needs removing`,
        justification: `${item.justification} Confirm before removing it in ${rooms}: the reading can't be compared yet. Take a reference reading of the same material on the same meter scale.`,
        isRequired: true,
        quantity: size(unsure),
        unit: "m²",
      });
    }
  };

  addRemoval(DRYWALL, 20, {
    itemType: "demolish_drywall",
    description: "Demolish Affected Drywall",
    justification:
      "Drywall with moisture > 20% or Category 2/3 contamination requires removal per IICRC S500 and NCC 2022.",
    standardReference: DRYWALL_CLAUSE,
    clauseRefs: [DRYWALL_CLAUSE, "NCC 2022"],
    specification: "Remove to 300 mm above highest moisture reading",
  });

  // ── Carpet removal (Cat 2/3 or high moisture) ──────────────────────────────

  addRemoval(CARPET, 15, {
    itemType: "remove_carpet",
    description: "Remove Affected Carpet",
    justification:
      "Carpet affected by Category 2/3 water or high moisture requires removal per IICRC S500.",
    standardReference: EXTRACTION_CLAUSE,
    clauseRefs: [EXTRACTION_CLAUSE],
  });

  // ── Building code triggered items ──────────────────────────────────────────

  if (input.buildingCodeTriggers?.triggered) {
    const actions = input.buildingCodeTriggers.requiredActions;
    const codeRef = input.buildingCodeRequirements?.codeVersion ?? "NCC 2022";
    // Instruments come from lib/compliance/regulatory-registry, so a clause
    // reference cannot drift from the regulation it claims to cite.
    const auAsbestos = regulation("asbestos.presumption-year.au");
    const nzAsbestos = regulation("asbestos.presumption-year.nz");

    if (actions.some((a) => a.toLowerCase().includes("dehumidification"))) {
      if (
        !scopeItems.some((item) => item.itemType === "install_dehumidification")
      ) {
        scopeItems.push({
          itemType: "install_dehumidification",
          description:
            "Install Dehumidification Equipment (Building Code Requirement)",
          justification: `Building code requires dehumidification: ${input.buildingCodeRequirements?.requirements.dehumidificationRequired ?? "Mandatory"}`,
          standardReference: codeRef,
          clauseRefs: [codeRef],
          isRequired: true,
        });
      }
    }

    // Australian English: mould_testing (not mold_testing)
    if (
      actions.some(
        (a) =>
          a.toLowerCase().includes("mold testing") ||
          a.toLowerCase().includes("mould testing"),
      )
    ) {
      scopeItems.push({
        itemType: "mould_testing",
        description: "Mould Testing (Building Code Requirement)",
        justification:
          "Building code requires mould testing due to extended water exposure.",
        standardReference: codeRef,
        clauseRefs: [codeRef, "IICRC S520 §3"],
        isRequired: true,
      });
    }

    if (actions.some((a) => a.toLowerCase().includes("asbestos"))) {
      scopeItems.push({
        itemType: "asbestos_assessment",
        description: "Asbestos Assessment (Building Code Requirement)",
        // AUSTRALIAN PATHWAY. `ScopeDeterminationInput` carries no jurisdiction
        // and buildingCodeRequirements defaults to an NCC edition, so every item
        // this branch emits is an Australian one. The clause reference is taken
        // from the registry rather than typed: it previously read "WHS
        // Regulations 2011", which is neither the current instrument for most
        // states nor applicable at all to a New Zealand job -- a false legal
        // basis on a scope item an assessor reads.
        justification:
          `${auAsbestos.requirement} New Zealand is governed instead by the ${nzAsbestos.instrument}, under which 1 January 2000 is a likelihood boundary for presuming asbestos, not a ban date; this item is generated on the Australian pathway.`,
        standardReference: codeRef,
        clauseRefs: [codeRef, auAsbestos.instrument],
        isRequired: true,
      });
    }

    if (actions.some((a) => a.toLowerCase().includes("lead"))) {
      scopeItems.push({
        itemType: "lead_assessment",
        description: "Lead Paint Assessment (Building Code Requirement)",
        justification:
          "Building code requires lead paint assessment for pre-1970 buildings.",
        standardReference: codeRef,
        clauseRefs: [codeRef, "WHS Regulations 2011"],
        isRequired: true,
      });
    }
  }

  // ── Category 2/3: sanitise (Australian spelling) ───────────────────────────

  if (input.category === "2" || input.category === "3") {
    scopeItems.push({
      itemType: "sanitize_materials",
      description: "Sanitise Affected Materials",
      justification: `Category ${input.category} water requires sanitisation of affected materials.`,
      standardReference: CONTAMINATION_CLAUSE,
      clauseRefs: [CONTAMINATION_CLAUSE],
      isRequired: true,
      quantity: totalAffectedArea,
      unit: "m²",
    });
  }

  // ── Structural drying (always required) ────────────────────────────────────

  scopeItems.push({
    itemType: "dry_out_structure",
    description: "Dry Out Structure",
    justification:
      "Structural drying required per IICRC S500 to restore materials to pre-loss condition.",
    standardReference: STRUCTURAL_DRYING_CLAUSE,
    clauseRefs: [STRUCTURAL_DRYING_CLAUSE],
    isRequired: true,
  });

  return scopeItems;
}
