/**
 * Sprint G: Job-Type Workflow Definitions
 * Required evidence per claim type for 13 job types
 * Workflow configurations aligned to IICRC S500. Steps carry structured
 * clause references (`standardRefs`); the edition is named per job through
 * `formatStandardRef()` and `applicableStandard()`, never typed here (RA-8956).
 *
 * Each job type defines a sequence of workflow steps.
 * Each step specifies required and optional evidence classes,
 * risk tiers, and experience-level adaptations.
 */

import type { EvidenceClass } from "@/lib/types/evidence";
import {
  applicableStandard,
  type StandardKey,
  type StandardsJurisdiction,
  standardLabel
} from "@/lib/nir-standards-mapping";
import { ASBESTOS_PRESUMPTION_YEAR } from "@/lib/compliance/asbestos-era";

/** RA-8327: the asbestos years come from the registry, never a copy here. */
const ASBESTOS_ERA = `before ${ASBESTOS_PRESUMPTION_YEAR.AU} in AU, ${ASBESTOS_PRESUMPTION_YEAR.NZ} in NZ`;

/** Supported job types — maps to InspectionWorkflow.jobType */
export const JOB_TYPES = [
  "WATER_DAMAGE",
  "MOULD",
  "FIRE_SMOKE",
  "SEWAGE",
  "STORM",
  "IMPACT_DAMAGE",
  "VANDALISM",
  "CLANDESTINE_HAZARDOUS",
  "MAKE_SAFE",
  "CONTENTS_ONLY",
  "COMMERCIAL",
  "STRATA",
  "RESIDENTIAL",
  // RA-9008: not "BIOHAZARD", which is a Prisma ClaimType. normalizeClaimType
  // would then map every biohazard inspection to a template and switch on the
  // evidence gate in submit, validate and completeness. A distinct key keeps
  // this type to jobs where a technician picks it.
  "TRAUMA_BIOHAZARD",
] as const;

export type JobType = (typeof JOB_TYPES)[number];

/** Human-readable labels for job types */
export const JOB_TYPE_LABELS: Record<JobType, string> = {
  WATER_DAMAGE: "Water Damage",
  MOULD: "Mould Remediation",
  FIRE_SMOKE: "Fire & Smoke",
  SEWAGE: "Sewage / Category 3",
  STORM: "Storm Damage",
  IMPACT_DAMAGE: "Impact Damage",
  VANDALISM: "Vandalism",
  CLANDESTINE_HAZARDOUS: "Clandestine / Hazardous",
  MAKE_SAFE: "Stabilisation Only",
  CONTENTS_ONLY: "Contents Only",
  COMMERCIAL: "Commercial",
  STRATA: "Strata / Body Corporate",
  RESIDENTIAL: "Residential",
  TRAUMA_BIOHAZARD: "Trauma & Biohazard",
};

/** A single step definition within a workflow template */
export interface WorkflowStepDefinition {
  stepKey: string;
  stepTitle: string;
  stepDescription: string; // Verbose — apprentice mode
  stepDescriptionShort: string; // Condensed — experienced mode
  requiredEvidenceClasses: EvidenceClass[];
  optionalEvidenceClasses: EvidenceClass[];
  minimumEvidenceCount: number;
  isMandatory: boolean;
  riskTier: 1 | 2 | 3;
  escalationNote?: string;
  /**
   * RA-8276: the step only makes sense when water is present (psychrometric
   * baseline, moisture mapping, drying monitoring). The Claim Pathway engine
   * leaves these out of a pathway with no water.
   */
  waterOnly?: boolean;
  /**
   * RA-9007: the standard clauses this step implements. Display only. The
   * edition is added per job by `formatStandardRef()`, because a template has
   * no country and an AU job is governed by the Australian adoption.
   */
  standardRefs?: StandardRef[];
}

/**
 * RA-9007: a clause of an IICRC standard, numbered as in the clause maps
 * (brain-1 Wiki/knowledge/remediation-restoration/standards). The section is
 * a number or range only; no standard text is copied.
 */
export interface StandardRef {
  std: StandardKey;
  section: string;
}

/**
 * RA-9007: an advisory check a step should satisfy under the standard. Our
 * own words plus a clause reference. Never read by the submission gate,
 * the mandatory evidence count or the step rows: it blocks nothing.
 */
export interface StageCheck {
  checkKey: string;
  title: string;
  detail: string;
  ref: StandardRef;
}

/** Full workflow template for a job type */
export interface WorkflowTemplate {
  jobType: JobType;
  label: string;
  description: string;
  steps: WorkflowStepDefinition[];
  /** Risk escalation triggers — conditions that bump step risk tiers */
  riskEscalationTriggers?: string[];
}

// ============================================
// SHARED STEP DEFINITIONS (reused across job types)
// ============================================

const STEP_SITE_ARRIVAL: WorkflowStepDefinition = {
  stepKey: "site_arrival",
  stepTitle: "Site Arrival & Safety Assessment",
  stepDescription:
    "Arrive on site. Photograph the exterior of the property from the street. " +
    "Check for hazards: electrical, structural, slip/trip, contamination. " +
    "Record any PPE requirements. Note access restrictions.",
  stepDescriptionShort: "Exterior photo + hazard check + PPE note.",
  requiredEvidenceClasses: ["PHOTO_DAMAGE"],
  optionalEvidenceClasses: ["TECHNICIAN_NOTE", "VIDEO_WALKTHROUGH"],
  minimumEvidenceCount: 1,
  isMandatory: true,
  riskTier: 1,
};

const STEP_CLIENT_AUTHORITY: WorkflowStepDefinition = {
  stepKey: "client_authority",
  stepTitle: "Client Authority & Communication",
  stepDescription:
    "Obtain signed authority to proceed from the property owner or their representative. " +
    "Explain the inspection process and expected timeline. " +
    "Record client contact details and insurer claim number if available.",
  stepDescriptionShort: "Authority form signed + client details recorded.",
  requiredEvidenceClasses: ["AUTHORITY_FORM"],
  optionalEvidenceClasses: ["TECHNICIAN_NOTE"],
  minimumEvidenceCount: 1,
  isMandatory: true,
  riskTier: 1,
};

const STEP_INITIAL_DAMAGE_DOCUMENTATION: WorkflowStepDefinition = {
  stepKey: "initial_damage_documentation",
  stepTitle: "Initial Damage Documentation",
  stepDescription:
    "Photograph all visible damage areas. Include wide shots showing the full room " +
    "and close-up shots showing specific damage. Document the source/origin point " +
    "of the loss if identifiable. Note any pre-existing damage.",
  stepDescriptionShort: "Wide + close-up damage photos. Source/origin point.",
  requiredEvidenceClasses: ["PHOTO_DAMAGE"],
  optionalEvidenceClasses: ["VIDEO_WALKTHROUGH", "TECHNICIAN_NOTE"],
  minimumEvidenceCount: 3,
  isMandatory: true,
  riskTier: 1,
};

const STEP_ENVIRONMENTAL_READINGS: WorkflowStepDefinition = {
  stepKey: "environmental_readings",
  stepTitle: "Environmental Conditions Recording",
  stepDescription:
    "Record ambient temperature, relative humidity, and dew point for each affected room " +
    "and at least one unaffected reference room. Use a calibrated hygrometer. " +
    "Note air circulation status (HVAC, windows). These readings establish the " +
    "psychrometric baseline.",
  stepDescriptionShort: "Temp/RH/dew point per room + reference room.",
  requiredEvidenceClasses: ["AMBIENT_ENVIRONMENTAL"],
  optionalEvidenceClasses: ["TECHNICIAN_NOTE"],
  minimumEvidenceCount: 2,
  isMandatory: true,
  riskTier: 1,
  waterOnly: true,
  standardRefs: [{ std: "S500", section: "9.2.3" }],
};

const STEP_MOISTURE_SURVEY: WorkflowStepDefinition = {
  stepKey: "moisture_survey",
  stepTitle: "Initial Moisture Survey",
  stepDescription:
    "Conduct a systematic moisture survey of all affected and adjacent areas. " +
    "Use both pin-type and pinless moisture meters. Record readings on " +
    "walls (at 150mm, 600mm, and 1200mm heights), floors, and ceilings. " +
    "Map the moisture boundary — the line between wet and dry.",
  stepDescriptionShort: "Pin + pinless readings. Map moisture boundary.",
  requiredEvidenceClasses: ["MOISTURE_READING"],
  optionalEvidenceClasses: ["THERMAL_IMAGE", "FLOOR_PLAN"],
  minimumEvidenceCount: 5,
  isMandatory: true,
  riskTier: 2,
  escalationNote:
    "Elevated: Accurate moisture mapping is critical for drying scope.",
  waterOnly: true,
  standardRefs: [
    { std: "S500", section: "10.6.3" },
    { std: "S500", section: "10.6.8" },
  ],
};

const STEP_THERMAL_IMAGING: WorkflowStepDefinition = {
  stepKey: "thermal_imaging",
  stepTitle: "Thermal Imaging Survey",
  stepDescription:
    "Use an infrared camera to identify hidden moisture behind walls, ceilings, " +
    "and under floors. Capture thermal images of each affected area alongside " +
    "a standard photo of the same view for comparison.",
  stepDescriptionShort:
    "IR camera scan of all affected areas + comparison photos.",
  requiredEvidenceClasses: ["THERMAL_IMAGE"],
  optionalEvidenceClasses: ["PHOTO_DAMAGE"],
  minimumEvidenceCount: 2,
  isMandatory: false,
  riskTier: 1,
  waterOnly: true,
  standardRefs: [{ std: "S500", section: "10.6.8" }],
};

const STEP_FLOOR_PLAN_SKETCH: WorkflowStepDefinition = {
  stepKey: "floor_plan_sketch",
  stepTitle: "Floor Plan & Affected Area Sketch",
  stepDescription:
    "Create or annotate a floor plan showing all affected areas, equipment placement, " +
    "and moisture boundary lines. Mark room dimensions if creating from scratch. " +
    "This becomes the reference document for the drying plan.",
  stepDescriptionShort: "Annotated floor plan with affected areas + equipment.",
  requiredEvidenceClasses: ["FLOOR_PLAN"],
  optionalEvidenceClasses: ["TECHNICIAN_NOTE"],
  minimumEvidenceCount: 1,
  isMandatory: true,
  riskTier: 1,
};

const STEP_EQUIPMENT_DEPLOYMENT: WorkflowStepDefinition = {
  stepKey: "equipment_deployment",
  stepTitle: "Equipment Deployment & Documentation",
  stepDescription:
    "Deploy drying equipment (dehumidifiers, air movers, HEPA units). " +
    "Photograph each piece of equipment in position showing serial number/asset tag. " +
    "Record equipment type, serial number, and placement location.",
  stepDescriptionShort: "Deploy + photo each unit with serial visible.",
  requiredEvidenceClasses: ["PHOTO_EQUIPMENT", "EQUIPMENT_LOG"],
  optionalEvidenceClasses: ["FLOOR_PLAN"],
  minimumEvidenceCount: 2,
  isMandatory: true,
  riskTier: 1,
  // RA-8276: drying equipment; the Claim Pathway leaves it out with no water.
  waterOnly: true,
  standardRefs: [{ std: "S500", section: "12.5.1–12.5.3" }],
};

const STEP_SCOPE_OF_WORKS: WorkflowStepDefinition = {
  stepKey: "scope_of_works",
  stepTitle: "Scope of Works Documentation",
  stepDescription:
    "Document the full scope of restoration works required. Include demolition, " +
    "cleaning, drying, and any specialist works. Reference affected areas and " +
    "evidence collected. This forms the basis of the cost estimate.",
  stepDescriptionShort: "Full scope document referencing evidence collected.",
  requiredEvidenceClasses: ["SCOPE_DOCUMENT"],
  optionalEvidenceClasses: ["TECHNICIAN_NOTE"],
  minimumEvidenceCount: 1,
  isMandatory: true,
  riskTier: 1,
};

const STEP_COMPLETION_VERIFICATION: WorkflowStepDefinition = {
  stepKey: "completion_verification",
  stepTitle: "Completion Verification & Sign-Off",
  stepDescription:
    "Final moisture readings confirming materials have reached target drying goals. " +
    "Photograph restored areas showing completion standard. " +
    "Obtain client sign-off on completed works.",
  stepDescriptionShort:
    "Final readings at goal + completion photos + client sign-off.",
  requiredEvidenceClasses: [
    "MOISTURE_READING",
    "PHOTO_COMPLETION",
    "AUTHORITY_FORM",
  ],
  optionalEvidenceClasses: ["TECHNICIAN_NOTE"],
  minimumEvidenceCount: 3,
  isMandatory: true,
  riskTier: 2,
  escalationNote:
    "Elevated: Completion verification is insurance audit trigger.",
  standardRefs: [
    { std: "S500", section: "12.5.7" },
    { std: "S500", section: "12.6" },
  ],
};

/**
 * RA-8276: fire/smoke versions of three shared steps whose wording was
 * written for water (moisture boundaries, drying equipment, drying scope).
 * Same stepKey, evidence classes and counts as the shared steps, so existing
 * workflows, guidance lookups and the submission gate are unchanged; only the
 * instructions a fire technician reads change.
 */
const STEP_FIRE_FLOOR_PLAN_SKETCH: WorkflowStepDefinition = {
  ...STEP_FLOOR_PLAN_SKETCH,
  stepDescription:
    "Create or annotate a floor plan showing all affected areas, the fire " +
    "origin, smoke spread, equipment placement and where each residue test " +
    "was taken. Mark room dimensions if creating from scratch. This becomes " +
    "the reference document for the cleaning plan.",
  stepDescriptionShort:
    "Annotated floor plan: affected areas, origin, test points, equipment.",
};

const STEP_FIRE_EQUIPMENT_DEPLOYMENT: WorkflowStepDefinition = {
  ...STEP_EQUIPMENT_DEPLOYMENT,
  // Own key for the same reason: the shared key's guidance is for drying
  // equipment (air movers, dehumidifiers) and cites S500.
  stepKey: "equipment_setup",
  stepTitle: "Air Filtration & Equipment Setup",
  stepDescription:
    "Deploy air filtration (HEPA air scrubbers, with carbon filtration where " +
    "odour is present) and any odour control equipment. Photograph each piece " +
    "of equipment in position showing serial number/asset tag. Record " +
    "equipment type, serial number, and placement location. " +
    `Per ${standardLabel("S700")}.`,
  // Air filtration is fire work, needed with or without water.
  waterOnly: false,
  // RA-9007: cites S700 in its own wording; it must not inherit S500 drying refs.
  standardRefs: undefined,
};

const STEP_FIRE_SCOPE_OF_WORKS: WorkflowStepDefinition = {
  ...STEP_SCOPE_OF_WORKS,
  stepDescription:
    "Document the full scope of restoration works required. Include " +
    "cleaning by surface type, contents handling, odour control, removal " +
    "of anything the test patches show cannot be cleaned, and any specialist " +
    "works. Reference affected areas and evidence collected. This forms the " +
    "basis of the cost estimate.",
};

/**
 * RA-8276 review P1: the shared environmental step establishes a
 * psychrometric baseline for drying (S500). A fire job records site
 * conditions instead. Same key, evidence class and count, so the submission
 * gate is unchanged.
 */
const STEP_FIRE_ENVIRONMENTAL_READINGS: WorkflowStepDefinition = {
  ...STEP_ENVIRONMENTAL_READINGS,
  // Own key: guidance and validator references are looked up by stepKey,
  // and the shared key carries psychrometric/S500 wording (review round 2).
  stepKey: "site_conditions",
  stepTitle: "Site Conditions Recording",
  stepDescription:
    "Record ambient temperature and relative humidity for each affected room " +
    "and at least one unaffected reference room. Use a calibrated " +
    "thermo-hygrometer. Note air circulation status (HVAC, windows). These " +
    "readings record the site conditions the cleaning was carried out in.",
  stepDescriptionShort: "Temp/RH per room + reference room.",
  waterOnly: false,
  // RA-9007: not the S500 psychrometric baseline, so no S500 reference.
  standardRefs: undefined,
};

/**
 * RA-8276: fire/smoke completion. The shared step above requires
 * MOISTURE_READING, which a dry fire job cannot honestly supply. Fire
 * completion is proven by clearance (residue and odour) and completion
 * photos. Where water is also present, the Claim Pathway engine adds the
 * final moisture readings as a separate item.
 */
const STEP_FIRE_COMPLETION_VERIFICATION: WorkflowStepDefinition = {
  stepKey: "completion_verification",
  stepTitle: "Completion Verification & Sign-Off",
  stepDescription:
    "Repeat the residue test in each treated room and record the odour " +
    "clearance result against the baseline. Photograph restored areas " +
    "showing completion standard. Obtain client sign-off on completed works. " +
    `Per ${standardLabel("S700")}.`,
  stepDescriptionShort:
    "Clearance residue + odour results + completion photos + client sign-off.",
  requiredEvidenceClasses: ["PHOTO_COMPLETION", "AUTHORITY_FORM"],
  optionalEvidenceClasses: ["TECHNICIAN_NOTE", "LAB_RESULT"],
  minimumEvidenceCount: 3,
  isMandatory: true,
  riskTier: 2,
  escalationNote:
    "Elevated: Completion verification is insurance audit trigger.",
};

// ============================================
// JOB-TYPE SPECIFIC STEPS
// ============================================

const STEP_CONTAMINATION_ASSESSMENT: WorkflowStepDefinition = {
  stepKey: "contamination_assessment",
  stepTitle: "Contamination Assessment",
  stepDescription:
    "Assess contamination level. For Category 2 (grey water) or Category 3 (black water), " +
    "document the contamination source, affected materials, and required PPE level. " +
    "Take samples for lab analysis if contamination type is uncertain.",
  stepDescriptionShort: "Contamination source + PPE level + samples if needed.",
  requiredEvidenceClasses: ["PHOTO_DAMAGE", "TECHNICIAN_NOTE"],
  optionalEvidenceClasses: ["LAB_RESULT", "VIDEO_WALKTHROUGH"],
  minimumEvidenceCount: 2,
  isMandatory: true,
  riskTier: 3,
  escalationNote:
    "Critical: Contamination misclassification is a health/liability risk.",
  standardRefs: [
    { std: "S500", section: "10.6.7" },
    { std: "S500", section: "12.3" },
  ],
};

const STEP_MOULD_SAMPLING: WorkflowStepDefinition = {
  stepKey: "mould_sampling",
  stepTitle: "Mould Assessment & Sampling",
  stepDescription:
    "Record visible mould growth. Photograph all visible mould with scale reference. " +
    "Take air and surface samples for lab analysis per IICRC S520. " +
    "Record affected material types and area measurements. " +
    "Record what you observe; the mould condition is set by a qualified assessor.",
  stepDescriptionShort: "Mould photos with scale + air/surface samples.",
  requiredEvidenceClasses: ["PHOTO_DAMAGE", "LAB_RESULT"],
  optionalEvidenceClasses: ["TECHNICIAN_NOTE", "VIDEO_WALKTHROUGH"],
  minimumEvidenceCount: 3,
  isMandatory: true,
  riskTier: 3,
  escalationNote:
    "Critical: refer to a qualified assessor (for example, an occupational hygienist) " +
    "when the cause is unclear. Mould species are identified only by laboratory analysis.",
};

const STEP_FIRE_SMOKE_ASSESSMENT: WorkflowStepDefinition = {
  stepKey: "fire_smoke_assessment",
  stepTitle: "Fire & Smoke Damage Assessment",
  stepDescription:
    "Document fire origin point (if determinable). Photograph char patterns, " +
    "smoke damage, soot deposits on all surfaces. Record odour levels. " +
    "Note structural integrity concerns. Document contents damage.",
  stepDescriptionShort: "Origin + char/smoke/soot photos + structural notes.",
  requiredEvidenceClasses: ["PHOTO_DAMAGE", "TECHNICIAN_NOTE"],
  optionalEvidenceClasses: ["VIDEO_WALKTHROUGH", "THERMAL_IMAGE", "LAB_RESULT"],
  minimumEvidenceCount: 4,
  isMandatory: true,
  riskTier: 2,
  escalationNote:
    "Elevated: Structural compromise may require engineer referral.",
};

const STEP_HAZMAT_ASSESSMENT: WorkflowStepDefinition = {
  stepKey: "hazmat_assessment",
  stepTitle: "Hazardous Materials Assessment",
  stepDescription:
    `Identify potential hazardous materials: asbestos (buildings ${ASBESTOS_ERA}), ` +
    "lead paint, chemical contamination, biological hazards. " +
    "Do NOT disturb suspected asbestos — photograph and note location only. " +
    "Arrange licensed assessor if asbestos suspected. Record PPE worn.",
  stepDescriptionShort:
    "Hazmat ID + do not disturb asbestos + arrange assessor.",
  requiredEvidenceClasses: ["PHOTO_DAMAGE", "TECHNICIAN_NOTE"],
  optionalEvidenceClasses: ["LAB_RESULT", "THIRD_PARTY_REPORT"],
  minimumEvidenceCount: 2,
  isMandatory: true,
  riskTier: 3,
  escalationNote:
    "Critical: Asbestos/hazmat mishandling is a regulatory offence.",
};

const STEP_CONTENTS_INVENTORY: WorkflowStepDefinition = {
  stepKey: "contents_inventory",
  stepTitle: "Contents Inventory & Documentation",
  stepDescription:
    "Photograph and inventory all affected contents. Record item description, " +
    "condition (salvageable/non-salvageable), estimated value, and location. " +
    "Group items by room. Note any high-value or sentimental items separately.",
  stepDescriptionShort: "Photo inventory of all affected contents by room.",
  requiredEvidenceClasses: ["PHOTO_DAMAGE", "SCOPE_DOCUMENT"],
  optionalEvidenceClasses: ["VIDEO_WALKTHROUGH", "TECHNICIAN_NOTE"],
  minimumEvidenceCount: 3,
  isMandatory: true,
  riskTier: 1,
};

const STEP_STRUCTURAL_ASSESSMENT: WorkflowStepDefinition = {
  stepKey: "structural_assessment",
  stepTitle: "Structural Assessment",
  stepDescription:
    "Assess structural integrity of affected areas. Check for sagging ceilings, " +
    "warped framing, foundation cracks, water-damaged bearers/joists. " +
    "If structural compromise is suspected, recommend structural engineer. " +
    "Document all observations with photos and measurements.",
  stepDescriptionShort: "Check structure + refer engineer if compromised.",
  requiredEvidenceClasses: ["PHOTO_DAMAGE", "TECHNICIAN_NOTE"],
  optionalEvidenceClasses: ["THIRD_PARTY_REPORT", "VIDEO_WALKTHROUGH"],
  minimumEvidenceCount: 2,
  isMandatory: false,
  riskTier: 2,
  escalationNote: "Elevated: Structural issues require engineer sign-off.",
};

const STEP_MAKE_SAFE_ACTIONS: WorkflowStepDefinition = {
  stepKey: "make_safe_actions",
  stepTitle: "Stabilisation Actions",
  stepDescription:
    "Perform immediate stabilisation (make-safe): isolate electrical if water near wiring, " +
    "board up broken windows/doors, tarp damaged roof areas, " +
    "extract standing water, remove trip hazards. " +
    "Photograph before AND after each stabilisation action.",
  stepDescriptionShort:
    "Isolate hazards + extract water + before/after photos.",
  requiredEvidenceClasses: ["PHOTO_DAMAGE", "PHOTO_PROGRESS"],
  optionalEvidenceClasses: ["TECHNICIAN_NOTE", "VIDEO_WALKTHROUGH"],
  minimumEvidenceCount: 2,
  isMandatory: true,
  riskTier: 2,
  escalationNote:
    "Elevated: Stabilisation documentation protects against liability.",
};

const STEP_PROGRESS_MONITORING: WorkflowStepDefinition = {
  stepKey: "progress_monitoring",
  stepTitle: "Progress Monitoring & Daily Checks",
  stepDescription:
    "Record daily moisture readings at all mapped points. " +
    "Check equipment is running and positioned correctly. " +
    "Photograph any changes in conditions. Record environmental readings.",
  stepDescriptionShort:
    "Daily moisture + environmental readings + equipment check.",
  requiredEvidenceClasses: ["MOISTURE_READING", "AMBIENT_ENVIRONMENTAL"],
  optionalEvidenceClasses: ["PHOTO_PROGRESS", "EQUIPMENT_LOG"],
  minimumEvidenceCount: 3,
  isMandatory: true,
  riskTier: 1,
  waterOnly: true,
  standardRefs: [{ std: "S500", section: "12.5.6" }],
};

const STEP_STRATA_COMMON_AREAS: WorkflowStepDefinition = {
  stepKey: "strata_common_areas",
  stepTitle: "Common Area & Adjacent Lot Assessment",
  stepDescription:
    "Inspect common areas (corridors, stairwells, basement) and adjacent lots " +
    "for water migration. Record which lots are affected and contact strata manager. " +
    "Document common property vs lot property boundaries.",
  stepDescriptionShort: "Common areas + adjacent lots + strata boundary docs.",
  requiredEvidenceClasses: ["PHOTO_DAMAGE", "TECHNICIAN_NOTE"],
  optionalEvidenceClasses: ["MOISTURE_READING", "FLOOR_PLAN"],
  minimumEvidenceCount: 2,
  isMandatory: true,
  riskTier: 1,
};

// ============================================
// RA-9008: TRAUMA AND BIOHAZARD STEP VARIANTS
// ============================================
// These reuse existing stepKeys, as the fire steps do, so anything keyed by
// stepKey keeps working. They replace the water wording (categories, moisture
// readings, drying goals) that the shared steps carry. Clause numbers come
// from the brain-1 S540 clause map; the wording is ours.

const STEP_TRAUMA_CONTAMINATION_ASSESSMENT: WorkflowStepDefinition = {
  stepKey: "contamination_assessment",
  stepTitle: "Contamination & Penetration Assessment",
  stepDescription:
    "Map every area where blood, body fluids or other contamination is present, " +
    "including what is not obvious at first look. For each material, record how far " +
    "the contamination has gone in. Mark porous items that will be removed rather " +
    "than cleaned. Record the PPE level for each work zone.",
  stepDescriptionShort:
    "Affected areas + how far it went in + items to remove + PPE.",
  requiredEvidenceClasses: ["PHOTO_DAMAGE", "TECHNICIAN_NOTE"],
  optionalEvidenceClasses: ["VIDEO_WALKTHROUGH", "LAB_RESULT"],
  minimumEvidenceCount: 2,
  isMandatory: true,
  riskTier: 3,
  escalationNote:
    "Critical: missed contamination is an infection risk to the occupants.",
  standardRefs: [{ std: "S540", section: "8.1" }],
};

const STEP_TRAUMA_FLOOR_PLAN_SKETCH: WorkflowStepDefinition = {
  stepKey: "floor_plan_sketch",
  stepTitle: "Floor Plan & Work Zones",
  stepDescription:
    "Create or annotate a floor plan showing every affected area and the work " +
    "zones: where the crew puts on and takes off PPE, the contaminated zone and " +
    "the clean areas. Mark room dimensions if creating from scratch.",
  stepDescriptionShort: "Floor plan with affected areas + work zones.",
  requiredEvidenceClasses: ["FLOOR_PLAN"],
  optionalEvidenceClasses: ["TECHNICIAN_NOTE"],
  minimumEvidenceCount: 1,
  isMandatory: true,
  riskTier: 1,
  standardRefs: [{ std: "S540", section: "5.6" }],
};

const STEP_TRAUMA_SCOPE_OF_WORKS: WorkflowStepDefinition = {
  stepKey: "scope_of_works",
  stepTitle: "Scope of Works",
  stepDescription:
    "Write the scope: items and materials to remove, surfaces to clean and " +
    "disinfect, the order of work, how waste leaves the site, and how the result " +
    "will be checked before the area is handed back.",
  stepDescriptionShort: "Removals + cleaning order + waste + how it is checked.",
  requiredEvidenceClasses: ["SCOPE_DOCUMENT"],
  optionalEvidenceClasses: ["TECHNICIAN_NOTE"],
  minimumEvidenceCount: 1,
  isMandatory: true,
  riskTier: 2,
  standardRefs: [
    { std: "S540", section: "8.10" },
    { std: "S540", section: "8.11" },
  ],
};

const STEP_TRAUMA_COMPLETION_VERIFICATION: WorkflowStepDefinition = {
  stepKey: "completion_verification",
  stepTitle: "Verification & Sign-Off",
  stepDescription:
    "Check the cleaned areas against the scope before handing them back. Record " +
    "how the result was checked and what was found. Photograph each area. " +
    "Obtain sign-off from the person who authorised the work.",
  stepDescriptionShort:
    "Result checked + how + completion photos + sign-off.",
  requiredEvidenceClasses: [
    "PHOTO_COMPLETION",
    "TECHNICIAN_NOTE",
    "AUTHORITY_FORM",
  ],
  optionalEvidenceClasses: ["LAB_RESULT", "THIRD_PARTY_REPORT"],
  minimumEvidenceCount: 3,
  isMandatory: true,
  riskTier: 2,
  escalationNote:
    "Elevated: handing back an area that has not been checked is a health risk.",
  standardRefs: [{ std: "S540", section: "8.12" }],
};

// ============================================
// WORKFLOW TEMPLATES — 14 JOB TYPES
// ============================================

const WORKFLOW_WATER_DAMAGE: WorkflowTemplate = {
  jobType: "WATER_DAMAGE",
  label: "Water Damage",
  description:
    "Standard water damage restoration — Category 1, 2, or 3 water loss.",
  steps: [
    STEP_SITE_ARRIVAL,
    STEP_CLIENT_AUTHORITY,
    STEP_INITIAL_DAMAGE_DOCUMENTATION,
    STEP_ENVIRONMENTAL_READINGS,
    STEP_MOISTURE_SURVEY,
    STEP_THERMAL_IMAGING,
    STEP_CONTAMINATION_ASSESSMENT,
    STEP_FLOOR_PLAN_SKETCH,
    STEP_EQUIPMENT_DEPLOYMENT,
    STEP_SCOPE_OF_WORKS,
    STEP_PROGRESS_MONITORING,
    STEP_COMPLETION_VERIFICATION,
  ],
  riskEscalationTriggers: [
    "Category 3 water detected — upgrade contamination step to risk tier 3",
    `Asbestos-era building (${ASBESTOS_ERA}) — add hazmat assessment step`,
    "Loss > 72 hours old — upgrade mould risk assessment",
  ],
};

const WORKFLOW_MOULD: WorkflowTemplate = {
  jobType: "MOULD",
  label: "Mould Remediation",
  description: "Mould assessment and remediation per IICRC S520.",
  steps: [
    STEP_SITE_ARRIVAL,
    STEP_CLIENT_AUTHORITY,
    STEP_INITIAL_DAMAGE_DOCUMENTATION,
    STEP_ENVIRONMENTAL_READINGS,
    STEP_MOULD_SAMPLING,
    STEP_MOISTURE_SURVEY,
    STEP_HAZMAT_ASSESSMENT,
    STEP_FLOOR_PLAN_SKETCH,
    STEP_EQUIPMENT_DEPLOYMENT,
    STEP_SCOPE_OF_WORKS,
    STEP_PROGRESS_MONITORING,
    STEP_COMPLETION_VERIFICATION,
  ],
  riskEscalationTriggers: [
    // RA-8540: no species named from what a technician sees, and no area
    // threshold stated as law without a cited regulator source.
    "Cause of mould unclear or growth extensive — refer to a qualified assessor (for example, an occupational hygienist)",
    "Laboratory report received — attach it; the assessor sets the mould condition",
    "Occupant health complaints — medical referral recommended",
  ],
};

const WORKFLOW_FIRE_SMOKE: WorkflowTemplate = {
  jobType: "FIRE_SMOKE",
  label: "Fire & Smoke",
  description: "Fire and smoke damage assessment and restoration.",
  steps: [
    STEP_SITE_ARRIVAL,
    STEP_CLIENT_AUTHORITY,
    STEP_FIRE_SMOKE_ASSESSMENT,
    STEP_STRUCTURAL_ASSESSMENT,
    STEP_HAZMAT_ASSESSMENT,
    STEP_CONTENTS_INVENTORY,
    STEP_FIRE_ENVIRONMENTAL_READINGS,
    STEP_FIRE_FLOOR_PLAN_SKETCH,
    STEP_FIRE_EQUIPMENT_DEPLOYMENT,
    STEP_FIRE_SCOPE_OF_WORKS,
    STEP_FIRE_COMPLETION_VERIFICATION,
  ],
  riskEscalationTriggers: [
    "Structural damage detected — engineer referral mandatory",
    "Asbestos-containing materials disturbed by fire — licensed removal",
    "Electrical system compromised — electrician clearance before re-entry",
  ],
};

const WORKFLOW_SEWAGE: WorkflowTemplate = {
  jobType: "SEWAGE",
  label: "Sewage / Category 3",
  description: "Category 3 black water — sewage backup or contaminated flood.",
  steps: [
    STEP_SITE_ARRIVAL,
    STEP_CLIENT_AUTHORITY,
    STEP_CONTAMINATION_ASSESSMENT,
    STEP_INITIAL_DAMAGE_DOCUMENTATION,
    STEP_ENVIRONMENTAL_READINGS,
    STEP_MOISTURE_SURVEY,
    STEP_HAZMAT_ASSESSMENT,
    STEP_FLOOR_PLAN_SKETCH,
    STEP_EQUIPMENT_DEPLOYMENT,
    STEP_SCOPE_OF_WORKS,
    STEP_PROGRESS_MONITORING,
    STEP_COMPLETION_VERIFICATION,
  ],
  riskEscalationTriggers: [
    "All sewage jobs are minimum risk tier 2",
    "Contamination spread to multiple rooms — full PPE mandatory",
    "Porous materials affected — mandatory removal (no drying)",
  ],
};

const WORKFLOW_STORM: WorkflowTemplate = {
  jobType: "STORM",
  label: "Storm Damage",
  description: "Storm, hail, wind, and flood damage assessment.",
  steps: [
    STEP_SITE_ARRIVAL,
    STEP_CLIENT_AUTHORITY,
    STEP_INITIAL_DAMAGE_DOCUMENTATION,
    STEP_STRUCTURAL_ASSESSMENT,
    STEP_MAKE_SAFE_ACTIONS,
    STEP_ENVIRONMENTAL_READINGS,
    STEP_MOISTURE_SURVEY,
    STEP_FLOOR_PLAN_SKETCH,
    STEP_EQUIPMENT_DEPLOYMENT,
    STEP_SCOPE_OF_WORKS,
    STEP_PROGRESS_MONITORING,
    STEP_COMPLETION_VERIFICATION,
  ],
  riskEscalationTriggers: [
    "Roof breach — tarp immediately, check ceiling structural integrity",
    "Flash flood / overland flow — treat as Category 3 contamination",
    "Multiple properties affected — coordinate with strata/council",
  ],
};

const WORKFLOW_IMPACT_DAMAGE: WorkflowTemplate = {
  jobType: "IMPACT_DAMAGE",
  label: "Impact Damage",
  description: "Vehicle impact, falling tree, or structural impact damage.",
  steps: [
    STEP_SITE_ARRIVAL,
    STEP_CLIENT_AUTHORITY,
    STEP_STRUCTURAL_ASSESSMENT,
    STEP_INITIAL_DAMAGE_DOCUMENTATION,
    STEP_MAKE_SAFE_ACTIONS,
    STEP_ENVIRONMENTAL_READINGS,
    STEP_MOISTURE_SURVEY,
    STEP_FLOOR_PLAN_SKETCH,
    STEP_SCOPE_OF_WORKS,
    STEP_COMPLETION_VERIFICATION,
  ],
  riskEscalationTriggers: [
    "Structural compromise — engineer mandatory before entry",
    "Water ingress from impact — add full moisture workflow",
  ],
};

const WORKFLOW_VANDALISM: WorkflowTemplate = {
  jobType: "VANDALISM",
  label: "Vandalism",
  description: "Intentional property damage — vandalism or break-in.",
  steps: [
    STEP_SITE_ARRIVAL,
    STEP_CLIENT_AUTHORITY,
    STEP_INITIAL_DAMAGE_DOCUMENTATION,
    STEP_MAKE_SAFE_ACTIONS,
    STEP_CONTENTS_INVENTORY,
    STEP_FLOOR_PLAN_SKETCH,
    STEP_SCOPE_OF_WORKS,
    STEP_COMPLETION_VERIFICATION,
  ],
  riskEscalationTriggers: [
    "Police investigation active — do not disturb crime scene areas",
    "Water damage from burst pipes — add full moisture workflow",
    "Fire damage from arson — add fire/smoke workflow",
  ],
};

const WORKFLOW_CLANDESTINE: WorkflowTemplate = {
  jobType: "CLANDESTINE_HAZARDOUS",
  label: "Clandestine / Hazardous",
  description: "Former clandestine drug lab or hazardous contamination site.",
  steps: [
    STEP_SITE_ARRIVAL,
    STEP_CLIENT_AUTHORITY,
    STEP_HAZMAT_ASSESSMENT,
    STEP_CONTAMINATION_ASSESSMENT,
    STEP_INITIAL_DAMAGE_DOCUMENTATION,
    STEP_ENVIRONMENTAL_READINGS,
    STEP_FLOOR_PLAN_SKETCH,
    STEP_SCOPE_OF_WORKS,
    STEP_COMPLETION_VERIFICATION,
  ],
  riskEscalationTriggers: [
    "ALL steps minimum risk tier 3 for clandestine jobs",
    "State EPA notification may be required",
    "Licensed hazmat remediation contractor mandatory",
    "Post-remediation clearance testing required by independent assessor",
  ],
};

const WORKFLOW_MAKE_SAFE: WorkflowTemplate = {
  jobType: "MAKE_SAFE",
  label: "Stabilisation Only",
  description:
    "Emergency stabilisation (make-safe) — no full restoration scope.",
  steps: [
    STEP_SITE_ARRIVAL,
    STEP_CLIENT_AUTHORITY,
    STEP_INITIAL_DAMAGE_DOCUMENTATION,
    STEP_MAKE_SAFE_ACTIONS,
    STEP_SCOPE_OF_WORKS,
  ],
  riskEscalationTriggers: [
    "If water present — add basic moisture readings for documentation",
    "If structural concern — do not enter, call engineer",
  ],
};

const WORKFLOW_CONTENTS_ONLY: WorkflowTemplate = {
  jobType: "CONTENTS_ONLY",
  label: "Contents Only",
  description:
    "Contents pack-out, cleaning, and restoration — no structural works.",
  steps: [
    STEP_SITE_ARRIVAL,
    STEP_CLIENT_AUTHORITY,
    STEP_CONTENTS_INVENTORY,
    STEP_INITIAL_DAMAGE_DOCUMENTATION,
    STEP_SCOPE_OF_WORKS,
    STEP_COMPLETION_VERIFICATION,
  ],
  riskEscalationTriggers: [
    "High-value items (>$5,000 individual) — itemised photo documentation",
    "Contaminated contents (cat 2/3) — decontamination protocol",
  ],
};

const WORKFLOW_COMMERCIAL: WorkflowTemplate = {
  jobType: "COMMERCIAL",
  label: "Commercial",
  description: "Commercial property — office, retail, warehouse, industrial.",
  steps: [
    STEP_SITE_ARRIVAL,
    STEP_CLIENT_AUTHORITY,
    STEP_INITIAL_DAMAGE_DOCUMENTATION,
    STEP_ENVIRONMENTAL_READINGS,
    STEP_MOISTURE_SURVEY,
    STEP_THERMAL_IMAGING,
    STEP_CONTAMINATION_ASSESSMENT,
    STEP_STRUCTURAL_ASSESSMENT,
    STEP_CONTENTS_INVENTORY,
    STEP_FLOOR_PLAN_SKETCH,
    STEP_EQUIPMENT_DEPLOYMENT,
    STEP_SCOPE_OF_WORKS,
    STEP_PROGRESS_MONITORING,
    STEP_COMPLETION_VERIFICATION,
  ],
  riskEscalationTriggers: [
    "Business interruption — expedited drying timeline",
    "Server room / data centre affected — specialist IT recovery",
    "Food preparation area — health authority notification",
    "Asbestos-era commercial building — full hazmat assessment",
  ],
};

const WORKFLOW_STRATA: WorkflowTemplate = {
  jobType: "STRATA",
  label: "Strata / Body Corporate",
  description: "Multi-unit strata property — complex ownership boundaries.",
  steps: [
    STEP_SITE_ARRIVAL,
    STEP_CLIENT_AUTHORITY,
    STEP_INITIAL_DAMAGE_DOCUMENTATION,
    STEP_STRATA_COMMON_AREAS,
    STEP_ENVIRONMENTAL_READINGS,
    STEP_MOISTURE_SURVEY,
    STEP_THERMAL_IMAGING,
    STEP_FLOOR_PLAN_SKETCH,
    STEP_EQUIPMENT_DEPLOYMENT,
    STEP_SCOPE_OF_WORKS,
    STEP_PROGRESS_MONITORING,
    STEP_COMPLETION_VERIFICATION,
  ],
  riskEscalationTriggers: [
    "Multiple lots affected — separate scope per lot",
    "Common property vs lot boundary dispute — document carefully",
    "Strata manager approval required for common area works",
  ],
};

const WORKFLOW_RESIDENTIAL: WorkflowTemplate = {
  jobType: "RESIDENTIAL",
  label: "Residential",
  description: "Standard residential property — house, townhouse, apartment.",
  steps: [
    STEP_SITE_ARRIVAL,
    STEP_CLIENT_AUTHORITY,
    STEP_INITIAL_DAMAGE_DOCUMENTATION,
    STEP_ENVIRONMENTAL_READINGS,
    STEP_MOISTURE_SURVEY,
    STEP_THERMAL_IMAGING,
    STEP_FLOOR_PLAN_SKETCH,
    STEP_EQUIPMENT_DEPLOYMENT,
    STEP_SCOPE_OF_WORKS,
    STEP_PROGRESS_MONITORING,
    STEP_COMPLETION_VERIFICATION,
  ],
  riskEscalationTriggers: [
    "Category 2/3 water — add contamination assessment",
    "Pre-1990 building — add hazmat assessment for asbestos",
    "Loss > 48 hours old — add mould sampling",
  ],
};

const WORKFLOW_TRAUMA_BIOHAZARD: WorkflowTemplate = {
  jobType: "TRAUMA_BIOHAZARD",
  label: "Trauma & Biohazard",
  description:
    "Trauma, crime scene, unattended death and blood or body fluid cleanup (IICRC S540).",
  steps: [
    STEP_SITE_ARRIVAL,
    STEP_CLIENT_AUTHORITY,
    STEP_HAZMAT_ASSESSMENT,
    STEP_TRAUMA_CONTAMINATION_ASSESSMENT,
    STEP_INITIAL_DAMAGE_DOCUMENTATION,
    STEP_TRAUMA_FLOOR_PLAN_SKETCH,
    STEP_TRAUMA_SCOPE_OF_WORKS,
    STEP_TRAUMA_COMPLETION_VERIFICATION,
  ],
  riskEscalationTriggers: [
    "Scene not yet released by police or the coroner — do not start",
    "Signs of a clandestine drug laboratory — stop, leave, and refer to a licensed assessor",
    "Needlestick or splash exposure — follow the exposure incident procedure",
  ],
};

// ============================================
// EXPORTED LOOKUP & UTILITY FUNCTIONS
// ============================================

/** All workflow templates indexed by job type */
export const WORKFLOW_TEMPLATES: Record<JobType, WorkflowTemplate> = {
  WATER_DAMAGE: WORKFLOW_WATER_DAMAGE,
  MOULD: WORKFLOW_MOULD,
  FIRE_SMOKE: WORKFLOW_FIRE_SMOKE,
  SEWAGE: WORKFLOW_SEWAGE,
  STORM: WORKFLOW_STORM,
  IMPACT_DAMAGE: WORKFLOW_IMPACT_DAMAGE,
  VANDALISM: WORKFLOW_VANDALISM,
  CLANDESTINE_HAZARDOUS: WORKFLOW_CLANDESTINE,
  MAKE_SAFE: WORKFLOW_MAKE_SAFE,
  CONTENTS_ONLY: WORKFLOW_CONTENTS_ONLY,
  COMMERCIAL: WORKFLOW_COMMERCIAL,
  STRATA: WORKFLOW_STRATA,
  RESIDENTIAL: WORKFLOW_RESIDENTIAL,
  TRAUMA_BIOHAZARD: WORKFLOW_TRAUMA_BIOHAZARD,
};

/** Get the workflow template for a given job type */
export function getWorkflowTemplate(jobType: JobType): WorkflowTemplate {
  const template = WORKFLOW_TEMPLATES[jobType];
  if (!template) {
    throw new Error(`Unknown job type: ${jobType}`);
  }
  return template;
}

/**
 * Build WorkflowStep create-data from a template for Prisma insertion.
 * Returns an array of objects ready for prisma.workflowStep.createMany().
 */
export function buildWorkflowStepsData(
  workflowId: string,
  jobType: JobType,
): Array<{
  workflowId: string;
  stepOrder: number;
  stepKey: string;
  stepTitle: string;
  stepDescription: string | null;
  stepDescriptionShort: string | null;
  requiredEvidenceClasses: string;
  optionalEvidenceClasses: string | null;
  minimumEvidenceCount: number;
  isMandatory: boolean;
  riskTier: number;
  escalationNote: string | null;
  status: "NOT_STARTED";
  updatedAt: Date;
}> {
  const template = getWorkflowTemplate(jobType);
  const now = new Date();

  return template.steps.map((step, index) => ({
    workflowId,
    stepOrder: index,
    stepKey: step.stepKey,
    stepTitle: step.stepTitle,
    stepDescription: step.stepDescription,
    stepDescriptionShort: step.stepDescriptionShort,
    requiredEvidenceClasses: JSON.stringify(step.requiredEvidenceClasses),
    optionalEvidenceClasses:
      step.optionalEvidenceClasses.length > 0
        ? JSON.stringify(step.optionalEvidenceClasses)
        : null,
    minimumEvidenceCount: step.minimumEvidenceCount,
    isMandatory: step.isMandatory,
    riskTier: step.riskTier,
    escalationNote: step.escalationNote ?? null,
    status: "NOT_STARTED" as const,
    updatedAt: now,
  }));
}

/**
 * Calculate the total mandatory evidence count for a job type.
 * Used for submission gate validation.
 */
export function getMandatoryEvidenceCount(jobType: JobType): number {
  const template = getWorkflowTemplate(jobType);
  return template.steps
    .filter((s) => s.isMandatory)
    .reduce((sum, s) => sum + s.minimumEvidenceCount, 0);
}

/**
 * Get all required evidence classes for a job type (deduplicated).
 */
export function getRequiredEvidenceClasses(jobType: JobType): EvidenceClass[] {
  const template = getWorkflowTemplate(jobType);
  const classes = new Set<EvidenceClass>();
  for (const step of template.steps) {
    if (step.isMandatory) {
      for (const cls of step.requiredEvidenceClasses) {
        classes.add(cls);
      }
    }
  }
  return Array.from(classes);
}

// ============================================
// RA-9007: ADVISORY STAGE CHECKS AND CITATIONS
// ============================================

const s500 = (section: string): StandardRef => ({ std: "S500", section });
const s540 = (section: string): StandardRef => ({ std: "S540", section });

/**
 * Advisory checks per job type, keyed by an EXISTING stepKey. They sit
 * outside `steps[]` on purpose: step rows are copied once when a workflow
 * starts and the submission gate reads `steps[]` live, so a new step would
 * miss existing jobs and could change what blocks submission. Looked up live
 * by stepKey, these reach every job of the type and block nothing.
 *
 * Wording is ours; only clause numbers come from the brain-1 clause maps
 * (grade A1): S500 in 2021 numbering for water (RA-9007), the 2023 S540 for
 * trauma and biohazard (RA-9008). The S540 map is a draft that covers
 * recognition and safe response, so the checks stay at the clauses it names.
 */
const STAGE_CHECKS: Partial<
  Record<JobType, Readonly<Record<string, readonly StageCheck[]>>>
> = {
  WATER_DAMAGE: {
    site_arrival: [
      {
        checkKey: "safety_survey_before_entry",
        title: "Safety survey before entry",
        detail:
          "Check structure, power and gas before anyone goes in. Remove or " +
          "manage each hazard before restoration starts.",
        ref: s500("12.2.4"),
      },
    ],
    client_authority: [
      {
        checkKey: "signed_authority",
        title: "Signed authority before any work",
        detail:
          "Written authority from the owner or their agent, signed before " +
          "any service starts.",
        ref: s500("9.1.1"),
      },
      {
        checkKey: "contract_names_goals",
        title: "Contract names the work and the drying goals",
        detail:
          "The written contract names the parties, the work, the known " +
          "limitations and the drying goals.",
        ref: s500("9.1.2"),
      },
    ],
    initial_damage_documentation: [
      {
        checkKey: "source_stopped",
        title: "Water source stopped",
        detail:
          "Find the source and stop, repair or contain it before " +
          "restoration. Extraction may start earlier to limit spread.",
        ref: s500("12.2.5"),
      },
      {
        checkKey: "pre_existing_damage",
        title: "Pre-existing damage recorded",
        detail:
          "Separate old damage (wear, earlier leaks, staining) from this " +
          "loss, record it and tell the client.",
        ref: s500("10.6.4"),
      },
    ],
    environmental_readings: [
      {
        checkKey: "unaffected_reference",
        title: "Unaffected area logged as well",
        detail:
          "Log temperature and RH in an unaffected area as well as the " +
          "affected rooms, with the instrument used.",
        ref: s500("9.2.3"),
      },
    ],
    moisture_survey: [
      {
        checkKey: "dry_edge_reached",
        title: "Survey reaches dry material",
        detail:
          "Work outward from the source in every direction, including the " +
          "rooms beside, above and below, until readings are dry.",
        ref: s500("10.6.3"),
      },
      {
        checkKey: "dry_standard_set",
        title: "Dry standard and drying goal set",
        detail:
          "Read the same material in an unaffected area for the dry " +
          "standard, and record the drying goal for each material.",
        ref: s500("10.6.6"),
      },
    ],
    thermal_imaging: [
      {
        checkKey: "meter_confirms_thermal",
        title: "Meter confirms the thermal image",
        detail:
          "A thermal image only suggests moisture. Confirm each suspect " +
          "area with a moisture meter and record the reading.",
        ref: s500("10.6.8"),
      },
    ],
    contamination_assessment: [
      {
        checkKey: "determinations_with_reasons",
        title: "Category, Class and restorability, with reasons",
        detail:
          "Record the Category (allowing for time and temperature), the " +
          "Class and which materials can be restored, and why.",
        ref: s500("12.2.6–12.2.9"),
      },
      {
        checkKey: "iep_triggers_checked",
        title: "Independent expert triggers checked",
        detail:
          "High-risk occupants, a public-health building, likely health " +
          "effects or an unknown contaminant call for an independent expert.",
        ref: s500("10.6.7"),
      },
      {
        checkKey: "remediate_before_drying",
        title: "Category 2 or 3: remediate before drying",
        detail:
          "PPE, containment and bulk removal come before restorative " +
          "drying, with humidity controlled meanwhile.",
        ref: s500("12.3"),
      },
      {
        checkKey: "biocide_consent",
        title: "Written consent before any biocide",
        detail:
          "Written informed consent, the safety data sheet on site, label " +
          "directions followed and each application recorded.",
        ref: s500("12.3.10"),
      },
      {
        checkKey: "post_remediation_evaluation",
        title: "Post-remediation evaluation",
        detail:
          "After remediation, surfaces are visibly free of dust and debris " +
          "with no malodour before drying continues.",
        ref: s500("12.3.10.4"),
      },
    ],
    floor_plan_sketch: [
      {
        checkKey: "extent_on_plan",
        title: "Extent of migration on the plan",
        detail:
          "The plan shows how far the water went in every direction, " +
          "including wall bases and the spaces above and below.",
        ref: s500("10.6.3"),
      },
    ],
    equipment_deployment: [
      {
        checkKey: "written_drying_plan",
        title: "Written drying plan",
        detail:
          "Record the target conditions, the drying system (open, closed or " +
          "combination), the equipment and why it was sized that way.",
        ref: s500("12.2.2"),
      },
      {
        checkKey: "equipment_sized",
        title: "Equipment sized from the job",
        detail:
          "Size dehumidifiers and air movers from Class, wet area, build-out " +
          "and weather, then adjust from the readings.",
        ref: s500("12.5.1–12.5.3"),
      },
    ],
    scope_of_works: [
      {
        checkKey: "lccc_recorded",
        title: "Limitations, complexities, complications and conflicts",
        detail:
          "Record each one, agree limitations in writing before work, and " +
          "tell the owner in writing of any complication found later.",
        ref: s500("11"),
      },
      {
        checkKey: "departures_recorded",
        title: "Departures from the standard recorded",
        detail:
          "Where a client choice prevents compliance, record the reasons, " +
          "warn in writing and tell the parties.",
        ref: s500("9.2.6"),
      },
    ],
    progress_monitoring: [
      {
        checkKey: "same_meter_same_spots",
        title: "Same meter, same spots, at least daily",
        detail:
          "Read the same points with the same meter (or one checked against " +
          "it), and log air outside, in affected and unaffected areas and at " +
          "each dehumidifier.",
        ref: s500("12.5.6"),
      },
      {
        checkKey: "stalled_reading_acted_on",
        title: "A stalled reading changes the plan",
        detail:
          "If readings stop falling, change the drying set-up and record " +
          "what changed.",
        ref: s500("12.5.6"),
      },
    ],
    completion_verification: [
      {
        checkKey: "goals_proven_before_removal",
        title: "Equipment stays until the goals are proven",
        detail:
          "Remove drying equipment only once the readings meet the drying " +
          "goals recorded at the start.",
        ref: s500("12.5.7"),
      },
      {
        checkKey: "completion_sequence",
        title: "Repairs, final clean, then contents back",
        detail:
          "Licensed trades do the repairs, a final clean follows, and " +
          "contents go back last.",
        ref: s500("12.6"),
      },
    ],
  },
  TRAUMA_BIOHAZARD: {
    site_arrival: [
      {
        checkKey: "scene_released",
        title: "Scene released before work starts",
        detail:
          "Confirm police or the coroner has released the scene, and record " +
          "who released it and when. Nothing starts during an active " +
          "investigation.",
        ref: s540("A.1"),
      },
      {
        checkKey: "work_zones_set",
        title: "Work zones set up",
        detail:
          "Divide the site into work zones so contamination does not travel " +
          "into clean areas.",
        ref: s540("5.6"),
      },
      {
        checkKey: "tear_gas_residue",
        title: "Check for tear gas residue",
        detail:
          "If police used tear gas or a similar agent, treat the residue as a " +
          "separate hazard with its own controls.",
        ref: s540("7.3"),
      },
    ],
    client_authority: [
      {
        checkKey: "first_call_facts",
        title: "First call sets facts and expectations",
        detail:
          "Record what happened, who is responsible for the property and what " +
          "the family or owner has been told to expect.",
        ref: s540("5.4"),
      },
      {
        checkKey: "release_and_wishes_resolved",
        title: "Release and owner wishes agree",
        detail:
          "If the release conditions and what the owner or family wants " +
          "conflict, resolve it in writing before work starts.",
        ref: s540("7.4"),
      },
      {
        checkKey: "dignity_and_privacy",
        title: "Dignity and privacy",
        detail:
          "Treat the people affected with care. Keep details of the event and " +
          "the people private, including in photos and notes.",
        ref: s540("5.3.2"),
      },
    ],
    hazmat_assessment: [
      {
        checkKey: "fluids_treated_infectious",
        title: "All blood and body fluids treated as infectious",
        detail:
          "Use universal precautions for every crew member, whatever is known " +
          "about the people involved.",
        ref: s540("2.3.2"),
      },
      {
        checkKey: "exposure_control_plan",
        title: "Written exposure control plan on site",
        detail:
          "The crew works to a written exposure control plan, alongside the " +
          "business's work health and safety duties.",
        ref: s540("2.13"),
      },
      {
        checkKey: "decomposition_planned",
        title: "Decomposition planned for",
        detail:
          "Where there was decomposition, plan for odour, insects and pests, " +
          "and how far fluids may have spread.",
        ref: s540("8.3"),
      },
    ],
    contamination_assessment: [
      {
        checkKey: "penetration_by_material",
        title: "How far it went in, material by material",
        detail:
          "Sort each affected material by how deeply fluids have soaked in. " +
          "Porous materials that are soaked through are removed, not cleaned.",
        ref: s540("8.1"),
      },
    ],
    scope_of_works: [
      {
        checkKey: "removal_before_cleaning",
        title: "Removal comes first",
        detail:
          "Remove contaminated items and materials before cleaning the " +
          "surfaces left behind.",
        ref: s540("8.10"),
      },
      {
        checkKey: "clean_then_disinfect",
        title: "Clean, then disinfect, in order",
        detail:
          "Clean surfaces before disinfecting them, with a product suited to " +
          "the job. Leave it wet for the contact time on the product label and " +
          "record the product and time used.",
        ref: s540("8.11"),
      },
      {
        checkKey: "sharps_containers",
        title: "Sharps in proper containers",
        detail:
          "Needles and other sharps go into a sharps container. They are " +
          "never picked up by hand.",
        ref: s540("11.3.2"),
      },
      {
        checkKey: "exposure_incident_procedure",
        title: "Exposure incident procedure ready",
        detail:
          "A needlestick or splash has a set response and a written report. " +
          "The crew knows the steps before work starts.",
        ref: s540("8.9"),
      },
    ],
    completion_verification: [
      {
        checkKey: "result_evaluated",
        title: "Result checked before hand-back",
        detail:
          "Check every cleaned area against the scope before it is handed " +
          "back, and record how it was checked and what was found.",
        ref: s540("8.12"),
      },
    ],
  },
};

/** Advisory checks for one step of a job type; empty when there are none. */
export function getStageChecks(
  jobType: JobType,
  stepKey: string,
): readonly StageCheck[] {
  return STAGE_CHECKS[jobType]?.[stepKey] ?? [];
}

/**
 * RA-9008: the stepKeys that carry checks for a job type. A check keyed to a
 * stepKey the template does not have is never shown; tests compare this
 * with the template so that mistake fails.
 */
export function stageCheckStepKeys(jobType: JobType): string[] {
  return Object.keys(STAGE_CHECKS[jobType] ?? {});
}

/**
 * The citation for a clause on a specific job. The edition comes from
 * `applicableStandard()` (RA-8956): an AU job names the Australian adoption; an
 * NZ job does too for water (founder ruling R7), and the ANSI publication
 * otherwise. With no recorded country the edition is left
 * out rather than assuming Australia (see `citedStandards()`).
 */
export function formatStandardRef(
  ref: StandardRef,
  jurisdiction: StandardsJurisdiction | null,
): string {
  const designation =
    jurisdiction === null
      ? `IICRC ${ref.std}`
      : applicableStandard(ref.std, jurisdiction);
  return `${designation} §${ref.section}`;
}

/**
 * RA-9020: the one citation line for a step, for every screen that names a
 * clause beside it. Undefined when the job type or step carries no reference.
 */
export function formatStepRefs(
  jobType: string,
  stepKey: string,
  jurisdiction: StandardsJurisdiction | null,
): string | undefined {
  if (!(JOB_TYPES as readonly string[]).includes(jobType)) return undefined;
  const refs = getWorkflowTemplate(jobType as JobType).steps.find(
    (s) => s.stepKey === stepKey,
  )?.standardRefs;
  return refs?.map((r) => formatStandardRef(r, jurisdiction)).join("; ");
}

/** A step's live wording, citations and advisory checks for one job. */
export interface StepStandardsGuide {
  stepDescription: string;
  stepDescriptionShort: string;
  citations: string[];
  checks: Array<{
    checkKey: string;
    title: string;
    detail: string;
    citation: string;
  }>;
}

/**
 * RA-9007: the current template wording, citations and advisory checks for
 * each step of a job type, keyed by stepKey. Step rows keep the text copied
 * when the workflow started; this is how an existing job sees the corrected
 * wording and the edition that governs it. Null for an unknown job type.
 */
export function buildStepStandardsGuide(
  jobType: string,
  jurisdiction: StandardsJurisdiction | null,
): Record<string, StepStandardsGuide> | null {
  if (!(JOB_TYPES as readonly string[]).includes(jobType)) return null;
  const template = getWorkflowTemplate(jobType as JobType);
  const guide: Record<string, StepStandardsGuide> = {};
  for (const step of template.steps) {
    guide[step.stepKey] = {
      stepDescription: step.stepDescription,
      stepDescriptionShort: step.stepDescriptionShort,
      citations: (step.standardRefs ?? []).map((r) =>
        formatStandardRef(r, jurisdiction),
      ),
      checks: getStageChecks(jobType as JobType, step.stepKey).map((c) => ({
        checkKey: c.checkKey,
        title: c.title,
        detail: c.detail,
        citation: formatStandardRef(c.ref, jurisdiction),
      })),
    };
  }
  return guide;
}
