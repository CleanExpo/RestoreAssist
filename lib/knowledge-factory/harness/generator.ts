/**
 * Learning harness — synthetic job generator.
 *
 * Seeded and reproducible: job n of seed s is always the same job. Every job
 * is FICTIONAL (no address, name, insurer or real case data) and carries:
 *   - trueFacts:  the whole truth about the site;
 *   - facts:      what the technician actually recorded (some facts missing);
 *   - expert:     the hidden expert answer, built from trueFacts.
 *
 * Jobs cover all seven hazard domains in AU and NZ, multi-hazard mixes and
 * the edge cases that decide real scopes: buildings just either side of the
 * asbestos and lead presumption years (read from the regulatory registry,
 * never typed here), NZ rental use-only versus manufacture, mould
 * Conditions 2 and 3, Category 3 with vulnerable occupants, unknown lab
 * activity and field-kit meth screens.
 */

import { regulation } from "@/lib/compliance/regulatory-registry";
import { HAZARD_DOMAINS, type HazardDomain, type JobFacts, type Jurisdiction } from "../types";
import { FACTS } from "../facts";
import { expertAnswer, type ExpertAnswer } from "./expert";
import { chance, intBetween, makeRng, pick, subSeed, type Rng } from "./rng";

export interface SyntheticJob {
  id: string;
  jurisdiction: Jurisdiction;
  primary: HazardDomain;
  secondary?: HazardDomain;
  tags: string[];
  trueFacts: JobFacts;
  facts: JobFacts;
  expert: ExpertAnswer;
}

export interface GeneratorOptions {
  /** Share of recorded facts left blank (default 0.06). */
  missingRate?: number;
  /** Share of NZ jobs (default 0.35). */
  nzShare?: number;
  /** Share of jobs with a second hazard (default 0.25). */
  multiHazardRate?: number;
}

const yearOf = (id: string): number => Number(regulation(id).value);
const PRESUMPTION_YEARS: Record<Jurisdiction, number[]> = {
  AU: [yearOf("asbestos.presumption-year.au"), yearOf("lead.presumption-year.au")],
  NZ: [yearOf("asbestos.presumption-year.nz"), yearOf("lead.presumption-year.nz")],
};

function area(rng: Rng): number {
  // Mostly small rooms, a long tail of whole-house losses.
  const r = rng();
  if (r < 0.15) return Math.round((0.2 + rng() * 0.8) * 10) / 10;
  if (r < 0.75) return Math.round(1 + rng() * 14);
  return Math.round(15 + rng() * 105);
}

function baseFacts(rng: Rng, j: Jurisdiction, tags: string[]): JobFacts {
  let yearBuilt: number;
  if (chance(rng, 0.4)) {
    // Edge case: just either side of a presumption year.
    yearBuilt = pick(rng, PRESUMPTION_YEARS[j]) + intBetween(rng, -3, 2);
    tags.push("near-presumption-year");
  } else yearBuilt = intBetween(rng, 1920, 2024);
  return {
    waterCategory: "none",
    waterClass: "none",
    hoursSinceLoss: 0,
    yearBuilt,
    materialsToBeDisturbed: chance(rng, 0.5),
    paintedSurfacesDisturbed: chance(rng, 0.3),
    porousMaterialsAffected: false,
    vulnerableOccupants: chance(rng, 0.2),
    ceilingSagging: false,
    electricsWet: false,
    ceilingInsulationWet: false,
    bloodOrBodyFluids: false,
    decomposition: false,
    visibleMouldGrowth: false,
    mustyOdourNoVisibleGrowth: false,
    mouldCondition: "1",
    moistureSourceResolved: true,
    affectedAreaM2: area(rng),
    hvacAffected: chance(rng, 0.15),
    fireResidueType: "none",
    sootOnPorousSurfaces: false,
    electronicsExposed: false,
    occupiedDuringWorks: chance(rng, 0.5),
    clandestineSuspected: false,
    clandestineActivity: "use_only",
    propertyUse: rng() < 0.55 ? "residential" : rng() < 0.67 ? "rental_residential" : "commercial",
    methScreenMethod: "laboratory",
  };
}

function applyDomain(rng: Rng, d: HazardDomain, f: JobFacts, tags: string[]): void {
  switch (d) {
    case "water": {
      f.waterCategory = chance(rng, 0.6) ? "1" : "2";
      f.waterClass = pick(rng, ["1", "2", "3", "4"]);
      f.hoursSinceLoss = intBetween(rng, 1, 120);
      f.porousMaterialsAffected = chance(rng, 0.6);
      f.ceilingInsulationWet = f.waterClass === "3" ? chance(rng, 0.6) : chance(rng, 0.1);
      f.electricsWet = chance(rng, 0.15);
      f.ceilingSagging = f.waterClass === "3" ? chance(rng, 0.3) : false;
      if (Number(f.hoursSinceLoss) > 48) tags.push("standing-over-48h");
      return;
    }
    case "sewage": {
      f.waterCategory = "3";
      f.waterClass = pick(rng, ["1", "2", "3"]);
      f.hoursSinceLoss = intBetween(rng, 1, 96);
      f.porousMaterialsAffected = chance(rng, 0.8);
      f.vulnerableOccupants = chance(rng, 0.35);
      f.electricsWet = chance(rng, 0.15);
      if (f.vulnerableOccupants) tags.push("cat3-vulnerable-occupants");
      return;
    }
    case "biohazard": {
      f.bloodOrBodyFluids = true;
      f.decomposition = chance(rng, 0.3);
      f.porousMaterialsAffected = chance(rng, 0.6);
      return;
    }
    case "mould": {
      const condition = chance(rng, 0.35) ? "2" : "3";
      f.mouldCondition = condition;
      if (condition === "3") {
        f.visibleMouldGrowth = chance(rng, 0.92);
        f.mustyOdourNoVisibleGrowth = !f.visibleMouldGrowth;
      } else {
        // Settled spores often read as "visible mould" to a technician.
        f.visibleMouldGrowth = chance(rng, 0.4);
        f.mustyOdourNoVisibleGrowth = !f.visibleMouldGrowth && chance(rng, 0.4);
      }
      f.moistureSourceResolved = chance(rng, 0.7);
      f.hvacAffected = chance(rng, 0.2);
      tags.push(`mould-condition-${condition}`);
      return;
    }
    case "fire_smoke": {
      f.fireResidueType = pick(rng, ["protein", "synthetic", "natural", "mixed"]);
      f.sootOnPorousSurfaces = chance(rng, 0.6);
      f.electronicsExposed = chance(rng, 0.5);
      f.occupiedDuringWorks = chance(rng, 0.4);
      f.hvacAffected = chance(rng, 0.3);
      return;
    }
    case "clandestine": {
      f.clandestineSuspected = true;
      const r = rng();
      f.clandestineActivity = r < 0.3 ? "manufacture" : r < 0.85 ? "use_only" : "unknown";
      f.methScreenMethod = chance(rng, 0.5) ? "presumptive_kit" : "laboratory";
      f.porousMaterialsAffected = chance(rng, 0.6);
      if (f.clandestineActivity === "unknown") tags.push("lab-activity-unknown");
      return;
    }
    case "cross_hazard": {
      // A small clean-water job in an older building with something to disturb.
      f.waterCategory = "1";
      f.waterClass = pick(rng, ["1", "2"]);
      f.hoursSinceLoss = intBetween(rng, 1, 36);
      f.materialsToBeDisturbed = chance(rng, 0.8);
      f.paintedSurfacesDisturbed = chance(rng, 0.6);
      f.electricsWet = chance(rng, 0.4);
      f.ceilingSagging = chance(rng, 0.25);
      return;
    }
  }
}

export function generateJob(seed: number, index: number, opts: GeneratorOptions = {}): SyntheticJob {
  const rng = makeRng(subSeed(seed, index));
  const missingRate = opts.missingRate ?? 0.06;
  const jurisdiction: Jurisdiction = chance(rng, opts.nzShare ?? 0.35) ? "NZ" : "AU";
  const tags: string[] = [];
  const trueFacts = baseFacts(rng, jurisdiction, tags);
  const primary = pick(rng, HAZARD_DOMAINS);
  applyDomain(rng, primary, trueFacts, tags);
  let secondary: HazardDomain | undefined;
  if (chance(rng, opts.multiHazardRate ?? 0.25)) {
    secondary = pick(rng, HAZARD_DOMAINS.filter((d) => d !== primary));
    // A second water source must not overwrite the first water category.
    const keep = trueFacts.waterCategory !== "none" ? { ...trueFacts } : undefined;
    applyDomain(rng, secondary, trueFacts, tags);
    if (keep && (secondary === "water" || secondary === "sewage" || secondary === "cross_hazard")) {
      Object.assign(trueFacts, {
        waterCategory: keep.waterCategory,
        waterClass: keep.waterClass,
        hoursSinceLoss: keep.hoursSinceLoss,
      });
    }
    tags.push("multi-hazard");
  }
  if (jurisdiction === "NZ" && trueFacts.clandestineSuspected && trueFacts.propertyUse === "rental_residential") {
    tags.push(`nz-rental-${String(trueFacts.clandestineActivity)}`);
  }

  const facts: JobFacts = {};
  let dropped = 0;
  for (const k of Object.keys(FACTS)) {
    if (chance(rng, missingRate)) {
      dropped += 1;
      continue;
    }
    facts[k] = trueFacts[k];
  }
  if (dropped) tags.push("missing-facts");

  return {
    id: `syn-${seed}-${index}`,
    jurisdiction,
    primary,
    secondary,
    tags,
    trueFacts,
    facts,
    expert: expertAnswer(trueFacts, jurisdiction),
  };
}

export function* generateJobs(seed: number, count: number, opts: GeneratorOptions = {}, start = 0): Generator<SyntheticJob> {
  for (let i = start; i < count; i++) yield generateJob(seed, i, opts);
}
