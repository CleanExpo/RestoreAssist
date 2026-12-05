/**
 * RA-1131: Auto-SWMS Draft Generator
 *
 * Pure function — no side effects. Generates a Safe Work Method Statement draft
 * from an inspection's hazard data, citing ANSI/IICRC S500:2021 stabilisation
 * clauses and state WHS Act references.
 *
 * Authority:
 *   - ANSI/IICRC S500:2021 (water damage restoration)
 *   - State WHS Acts via lib/state-detection.ts
 *   - IICRC S520:2024 (mould remediation)
 */

import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import {
  asbestosEraBasis,
  presumeAsbestosFromEra,
  type AsbestosJurisdiction,
} from "@/lib/compliance/asbestos-era";
import { resolveStateInfo } from "@/lib/state-detection";

// ── Types ──────────────────────────────────────────────────────────────────

export type HazardCategory =
  | "electrical"
  | "gas"
  | "slip"
  | "biological"
  | "mould"
  | "asbestos_risk";

export type SwmsHazard = {
  category: HazardCategory;
  description: string;
  riskLevel: "HIGH" | "MEDIUM" | "LOW";
  controls: string[];
  clauseRefs: string[];
};

export type SwmsDraft = {
  inspectionId: string;
  hazards: SwmsHazard[];
  /** Deduplicated ANSI/IICRC S500:2021 clause references across all hazards */
  clauseRefs: string[];
  /** State WHS Act reference for this jurisdiction */
  stateWhsRefs: string[];
  signatoriesRequired: string[];
};

// ── Hazard definitions (clause-cited) ─────────────────────────────────────

const ELECTRICAL_HAZARD: SwmsHazard = {
  category: "electrical",
  description: "Electrical hazard — power supply not isolated at switchboard",
  riskLevel: "HIGH",
  controls: [
    "Isolate power at switchboard before entering affected area",
    "Verify isolation with non-contact voltage tester",
    "Tag and lock out switchboard (LOTO procedure)",
    "Do not operate electrical equipment in wet zones until clearance obtained",
  ],
  clauseRefs: [
    "ANSI/IICRC S500:2021 §7.1 — Stabilisation: electrical hazard isolation",
    "ANSI/IICRC S500:2021 §6.2 — Safety and personal protective equipment",
  ],
};

const GAS_HAZARD: SwmsHazard = {
  category: "gas",
  description: "Gas hazard — potential gas leak or supply not isolated",
  riskLevel: "HIGH",
  controls: [
    "Isolate gas supply at meter before entering affected area",
    "Ventilate area for minimum 15 minutes before commencing work",
    "No ignition sources in or adjacent to affected area",
    "Contact gas utility if meter is inaccessible",
  ],
  clauseRefs: [
    "ANSI/IICRC S500:2021 §7.1 — Stabilisation: gas isolation",
    "ANSI/IICRC S500:2021 §6.2 — Safety and personal protective equipment",
  ],
};

const SLIP_HAZARD: SwmsHazard = {
  category: "slip",
  description: "Slip/trip hazard — wet or saturated floor surfaces",
  riskLevel: "MEDIUM",
  controls: [
    "Place wet floor signage at all entry points",
    "Wear slip-resistant footwear (AS/NZS 2210.3)",
    "Remove standing water before commencing restoration works",
    "Establish safe walkways through affected area",
  ],
  clauseRefs: [
    "ANSI/IICRC S500:2021 §7.2 — Stabilisation: water removal sequence",
    "ANSI/IICRC S500:2021 §6.2 — Safety and personal protective equipment",
  ],
};

const BIOLOGICAL_HAZARD: SwmsHazard = {
  category: "biological",
  description:
    "Biological hazard — Category 3 (grossly contaminated) water source: sewage, biohazard or blood",
  riskLevel: "HIGH",
  controls: [
    "Full PPE: N95/P2 respirator, disposable coveralls, nitrile gloves, eye protection",
    "Restrict access to licensed remediation personnel only",
    "Establish decontamination zone at area boundary",
    "Bag and seal all contaminated materials; dispose per jurisdictional EPA regulations",
    "Disinfect all tools and equipment on exit",
  ],
  clauseRefs: [
    "ANSI/IICRC S500:2021 §10.4 — Category 3 water: grossly contaminated",
    "ANSI/IICRC S500:2021 §6.3 — Personal protective equipment for contaminated water",
    "ANSI/IICRC S500:2021 §11.1 — Containment for Category 3 restoration",
  ],
};

const MOULD_HAZARD: SwmsHazard = {
  category: "mould",
  description: "Mould hazard — active mould growth detected in affected area",
  riskLevel: "MEDIUM",
  controls: [
    "Establish containment barriers before disturbing mould growth",
    "P2/N95 respirator mandatory within containment zone",
    "Negative air pressure unit required for enclosed containment (HEPA filtered)",
    "HEPA vacuum all disturbed surfaces; wipe with antimicrobial solution",
    "Bag and seal mould-contaminated materials before transport",
  ],
  clauseRefs: [
    "ANSI/IICRC S500:2021 §12.1 — Mould presence during water damage restoration",
    "ANSI/IICRC S520:2024 §7 — Mould remediation: containment and removal",
    "ANSI/IICRC S500:2021 §6.3 — Personal protective equipment",
  ],
};

function asbestosRiskHazard(
  jurisdiction: AsbestosJurisdiction,
): SwmsHazard {
  const basis = asbestosEraBasis(jurisdiction);
  return {
    category: "asbestos_risk",
    description: `Asbestos risk — building constructed before ${basis.year}; asbestos-containing materials (ACM) may be present. ${basis.authority}.`,
    riskLevel: "HIGH",
    controls: [
      "Do not disturb suspect materials until asbestos assessment completed",
      "Engage licensed asbestos assessor before any demolition or material removal",
      "If ACM confirmed: engage licensed asbestos removalist (Class A or B as required)",
      "Asbestos management plan required before restoration proceeds",
      basis.guidance,
      "Notify the WHS regulator per jurisdictional requirements",
    ],
    clauseRefs: [
      "ANSI/IICRC S500:2021 §7.1 — Stabilisation: hazardous material identification",
      "ANSI/IICRC S500:2021 §6.4 — Hazardous building materials",
    ],
  };
}

// ── Main generator ─────────────────────────────────────────────────────────

/**
 * Generate a SWMS draft for the given inspection.
 * Reads MakeSafeAction rows, AffectedArea category, and WHSIncident types
 * to enumerate applicable hazards and cite ANSI/IICRC S500:2021 clauses.
 */
export async function generateSwmsDraft(
  inspectionId: string,
  db: Pick<Prisma.TransactionClient, "inspection"> = prisma,
): Promise<SwmsDraft> {
  const inspection = await db.inspection.findUnique({
    where: { id: inspectionId },
    select: {
      id: true,
      propertyPostcode: true,
      propertyCountry: true,
      propertyYearBuilt: true,
      // RA-8327: reads every row, history included, on purpose: a row can only add a hazard, never judge completion.
      makeSafeActions: {
        select: { action: true, applicable: true, completed: true },
        take: 10,
      },
      affectedAreas: {
        select: { category: true, affectedSquareFootage: true },
        take: 200,
      },
      whsIncidents: {
        select: { incidentType: true },
        take: 100,
      },
    },
  });

  if (!inspection) {
    throw new Error(`Inspection ${inspectionId} not found`);
  }

  const hazards: SwmsHazard[] = [];

  // Slip hazard is always present for water damage jobs
  hazards.push(SLIP_HAZARD);

  // ── MakeSafeAction-driven hazards ────────────────────────────────────────
  const actionMap = new Map(
    inspection.makeSafeActions.map((a) => [a.action, a]),
  );

  // Electrical: applicable (or not yet recorded) and not completed
  const powerAction = actionMap.get("power_isolated");
  if (!powerAction || (powerAction.applicable && !powerAction.completed)) {
    hazards.push(ELECTRICAL_HAZARD);
  }

  // Gas: applicable and not completed
  const gasAction = actionMap.get("gas_isolated");
  if (gasAction?.applicable && !gasAction.completed) {
    hazards.push(GAS_HAZARD);
  }

  // ── AffectedArea-driven hazards ───────────────────────────────────────────
  const hasCat3 = inspection.affectedAreas.some((a) => a.category === "3");
  if (hasCat3) {
    hazards.push(BIOLOGICAL_HAZARD);
  }

  const hasMould =
    inspection.affectedAreas.some((a) => a.category === "3") ||
    inspection.makeSafeActions.some(
      (a) => a.action === "mould_containment" && a.applicable,
    );
  if (hasMould) {
    hazards.push(MOULD_HAZARD);
  }

  // ── WHSIncident-driven hazards ────────────────────────────────────────────
  const incidentTypes = inspection.whsIncidents.map((i) =>
    i.incidentType.toLowerCase(),
  );
  const BIOHAZARD_TERMS = ["biohazard", "sewage", "blood"];
  const hasBiohazardIncident = incidentTypes.some((t) =>
    BIOHAZARD_TERMS.some((term) => t.includes(term)),
  );
  if (hasBiohazardIncident && !hasCat3) {
    // Cat3 already adds biological hazard; avoid duplicate
    hazards.push(BIOLOGICAL_HAZARD);
  }

  // ── Asbestos risk from the building's age ─────────────────────────────────
  // The threshold is jurisdictional and the two dates are NOT the same: AU
  // presumes ACM before 2004 (banned 31 Dec 2003), NZ before 2000. This used a
  // flat pre-1990 -- Queensland's asbestos-REGISTER exemption, applied to every
  // job in the country -- so a 1995 building anywhere produced a SWMS with no
  // asbestos hazard on it at all. See lib/compliance/asbestos-era.ts.
  const country = inspection.propertyCountry?.trim().toUpperCase();
  const stateInfo = resolveStateInfo({
    postcode: inspection.propertyPostcode,
    country: inspection.propertyCountry,
  });

  // Positive NZ only. A stored "AU" may be the schema default, so we do not
  // treat it as a confirmed country — resolveStateInfo already falls through
  // to the AU postcode map in that case. Asbestos era is NZ only when the
  // inspection actually recorded New Zealand (RA-7361).
  const jurisdiction: AsbestosJurisdiction =
    country === "NZ" || country === "NEW ZEALAND" ? "NZ" : "AU";

  if (presumeAsbestosFromEra(inspection.propertyYearBuilt, jurisdiction)) {
    hazards.push(asbestosRiskHazard(jurisdiction));
  }

  const whsRefs: string[] = [];
  if (stateInfo) {
    whsRefs.push(stateInfo.whsAct);
  }

  // Deduplicate clause refs across all hazards
  const allClauseRefs = Array.from(
    new Set(hazards.flatMap((h) => h.clauseRefs)),
  );

  return {
    inspectionId,
    hazards,
    clauseRefs: allClauseRefs,
    stateWhsRefs: whsRefs,
    signatoriesRequired: ["Site Supervisor", "Worker Representative"],
  };
}
