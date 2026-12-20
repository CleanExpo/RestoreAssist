/**
 * Knowledge Factory — fact catalogue.
 *
 * Every fact an atom can depend on. When a fact is unknown the engine turns
 * it into a question, so this catalogue doubles as Margot's room-by-room
 * question bank: the system only asks what changes the scope.
 */

import type { FactSpec } from "./types";

export const FACTS: Record<string, FactSpec> = {
  waterCategory: {
    key: "waterCategory",
    type: "enum",
    options: ["1", "2", "3", "none"],
    question: "What category is the water — clean (1), grey (2), black/sewage (3), or no water damage (none)?",
  },
  waterClass: {
    key: "waterClass",
    type: "enum",
    options: ["1", "2", "3", "4", "none"],
    question: "What class is the wetting (or none) — 1 small, 2 large, 3 overhead/saturated, 4 dense materials (hardwood, masonry, plaster)?",
  },
  hoursSinceLoss: {
    key: "hoursSinceLoss",
    type: "number",
    unit: "h",
    question: "How many hours since the water first escaped?",
  },
  yearBuilt: {
    key: "yearBuilt",
    type: "number",
    question: "What year was the building originally constructed? (Not the year of a later renovation — original materials can remain.)",
  },
  materialsToBeDisturbed: {
    key: "materialsToBeDisturbed",
    type: "boolean",
    question: "Will any wall, ceiling, floor or roof material be cut, drilled or removed?",
  },
  paintedSurfacesDisturbed: {
    key: "paintedSurfacesDisturbed",
    type: "boolean",
    question: "Will painted surfaces be sanded, scraped or demolished?",
  },
  porousMaterialsAffected: {
    key: "porousMaterialsAffected",
    type: "boolean",
    question: "Are porous materials (carpet, underlay, plasterboard, insulation) wet or contaminated?",
  },
  vulnerableOccupants: {
    key: "vulnerableOccupants",
    type: "boolean",
    question: "Are any occupants infants, elderly, pregnant, immunocompromised or living with a respiratory condition?",
  },
  ceilingSagging: {
    key: "ceilingSagging",
    type: "boolean",
    question: "Is any ceiling sagging or holding water?",
  },
  electricsWet: {
    key: "electricsWet",
    type: "boolean",
    question: "Has water reached power points, switches, lights or the switchboard?",
  },
  ceilingInsulationWet: {
    key: "ceilingInsulationWet",
    type: "boolean",
    question: "Is ceiling insulation wet?",
  },
  bloodOrBodyFluids: {
    key: "bloodOrBodyFluids",
    type: "boolean",
    question: "Are blood or other body fluids present?",
  },
  decomposition: {
    key: "decomposition",
    type: "boolean",
    question: "Is this an unattended death with decomposition?",
  },
  visibleMouldGrowth: {
    key: "visibleMouldGrowth",
    type: "boolean",
    question: "Is mould growth visible?",
  },
  mouldCondition: {
    key: "mouldCondition",
    type: "enum",
    options: ["1", "2", "3"],
    question:
      "What mould condition did the assessment find — 1 normal background, 2 settled spores or fragments (no growth), or 3 actual growth?",
  },
  mustyOdourNoVisibleGrowth: {
    key: "mustyOdourNoVisibleGrowth",
    type: "boolean",
    question: "Is there a musty odour without visible growth?",
  },
  moistureSourceResolved: {
    key: "moistureSourceResolved",
    type: "boolean",
    question: "Has the moisture source causing the mould been found and fixed?",
  },
  affectedAreaM2: {
    key: "affectedAreaM2",
    type: "number",
    unit: "m²",
    question: "How many square metres are affected?",
  },
  hvacAffected: {
    key: "hvacAffected",
    type: "boolean",
    question: "Was the air conditioning / ducted system running, or is it contaminated?",
  },
  fireResidueType: {
    key: "fireResidueType",
    type: "enum",
    options: ["protein", "synthetic", "natural", "mixed", "none"],
    question: "What mainly burned — food/protein, plastics/synthetics, timber/paper, or nothing (no fire)?",
  },
  sootOnPorousSurfaces: {
    key: "sootOnPorousSurfaces",
    type: "boolean",
    question: "Is soot on porous surfaces (unsealed plaster, ceilings, fabrics)?",
  },
  electronicsExposed: {
    key: "electronicsExposed",
    type: "boolean",
    question: "Were electronics or metal fittings exposed to smoke?",
  },
  occupiedDuringWorks: {
    key: "occupiedDuringWorks",
    type: "boolean",
    question: "Will anyone occupy the property during the works?",
  },
  clandestineSuspected: {
    key: "clandestineSuspected",
    type: "boolean",
    question: "Is there a police notice, lab equipment, chemical staining or a positive meth screen?",
  },
  clandestineActivity: {
    key: "clandestineActivity",
    type: "enum",
    options: ["manufacture", "use_only", "unknown"],
    question: "Was the property used to make drugs, only to use them, or is it unknown?",
  },
  propertyUse: {
    key: "propertyUse",
    type: "enum",
    options: ["residential", "rental_residential", "commercial"],
    question: "Is the property owner-occupied residential, rental residential, or commercial?",
  },
  methScreenMethod: {
    key: "methScreenMethod",
    type: "enum",
    options: ["presumptive_kit", "laboratory"],
    question: "Was the meth result from a presumptive field kit or an accredited laboratory?",
  },
};
