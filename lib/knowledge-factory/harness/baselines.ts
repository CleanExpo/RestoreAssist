/**
 * Baseline engines for A/B runs and tests.
 *
 * ROUND1_ATOMS is the engine as it shipped in round 1 (20/12/2026), rebuilt
 * from today's atoms. Round 2 wrote the round-1 findings into the atoms, so
 * the tests that prove the learner can find those gaps blind run against this
 * engine (the gaps no longer exist in the shipped one), and
 * `--base round1` on the CLI re-runs a learner against the round-1 start.
 *
 * Differences from ALL_ATOMS, each the exact round-1 definition:
 *   - no Condition 2 clean, no Category 2 porous removal, no grey-water
 *     re-assessment atom (added in round 2);
 *   - physical removal fires on any visible growth (@1);
 *   - containment fires on visible growth over 1 m² or with the HVAC (@1).
 */

import { ALL_ATOMS } from "../atoms";
import type { KnowledgeAtom } from "../types";

const ADDED_IN_ROUND_2 = new Set([
  "mould.condition2-hepa-damp-wipe@1",
  "water.cat2-porous-removal@1",
  "water.grey-water-deteriorates@1",
]);

const visible = { fact: "visibleMouldGrowth", op: "truthy" } as const;

export const ROUND1_ATOMS: readonly KnowledgeAtom[] = ALL_ATOMS.filter((a) => !ADDED_IN_ROUND_2.has(a.id)).map((a) => {
  if (a.id === "mould.physical-removal@2") return { ...a, id: "mould.physical-removal@1", when: visible };
  if (a.id === "mould.containment-negative-air@2")
    return {
      ...a,
      id: "mould.containment-negative-air@1",
      when: { all: [visible, { any: [{ fact: "affectedAreaM2", op: "gt", value: 1 }, { fact: "hvacAffected", op: "truthy" }] }] },
    };
  return a;
});

export const BASE_ENGINES = { shipped: ALL_ATOMS, round1: ROUND1_ATOMS } as const;
export type BaseEngine = keyof typeof BASE_ENGINES;
