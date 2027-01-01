/**
 * Knowledge Factory — the learning loop.
 *
 * Every completed job grades the atoms that fired on it: did the step it
 * required pass its clearance test (or, for atoms with no test, did the job
 * close without rework, regrowth or a dispute on that line)?
 *
 * Each atom keeps a Beta(α, β) belief about its pass rate. The prior strength
 * depends on evidence tier — a government threshold starts confident; a
 * pattern RestoreAssist noticed in its own jobs starts sceptical and must earn
 * its place. The lower credible bound, not the average, drives decisions, so
 * an atom with three lucky passes cannot outrank one with three hundred.
 *
 * Field-learned candidates are PROMOTED only when the lower bound clears the
 * bar with enough jobs behind it — the ratchet: the knowledge base only moves
 * up. Atoms whose bound falls below the review line are flagged for a human
 * hygienist, never silently changed. An atom is flagged only when even its
 * upper credible bound is below the review line, so thin evidence reads as
 * "learning", never as failure.
 */

import type { EvidenceTier } from "./types";

export interface Belief {
  alpha: number;
  beta: number;
}

export interface Outcome {
  atomId: string;
  passed: boolean;
}

/** Pseudo-counts (passes, fails) a tier starts with. */
export const TIER_PRIOR: Record<EvidenceTier, Belief> = {
  government: { alpha: 19, beta: 1 },
  standard: { alpha: 19, beta: 1 },
  peer_reviewed: { alpha: 9, beta: 1 },
  industry_practice: { alpha: 4, beta: 1 },
  field_outcome: { alpha: 1, beta: 1 },
};

export const PROMOTION = { minJobs: 20, minLowerBound: 0.85 } as const;
export const REVIEW_LINE = 0.7;

export function priorFor(tier: EvidenceTier): Belief {
  return { ...TIER_PRIOR[tier] };
}

export function update(belief: Belief, passed: boolean): Belief {
  return passed ? { alpha: belief.alpha + 1, beta: belief.beta } : { alpha: belief.alpha, beta: belief.beta + 1 };
}

export function mean(b: Belief): number {
  return b.alpha / (b.alpha + b.beta);
}

/**
 * Approximate 95% lower credible bound of a Beta belief (normal
 * approximation, clamped to [0, 1]). Good enough for ranking and gating;
 * exactness is not needed for a decision threshold.
 */
export function lowerBound(b: Belief): number {
  const n = b.alpha + b.beta;
  const m = b.alpha / n;
  const sd = Math.sqrt((m * (1 - m)) / (n + 1));
  return Math.max(0, Math.min(1, m - 1.96 * sd));
}

/** Approximate 95% upper credible bound — "confidently below" test for review. */
export function upperBound(b: Belief): number {
  const n = b.alpha + b.beta;
  const m = b.alpha / n;
  const sd = Math.sqrt((m * (1 - m)) / (n + 1));
  return Math.max(0, Math.min(1, m + 1.96 * sd));
}

export interface AtomStanding {
  atomId: string;
  belief: Belief;
  jobs: number;
  mean: number;
  lowerBound: number;
  status: "trusted" | "learning" | "promote" | "review";
}

/**
 * Fold a stream of outcomes into a standing per atom.
 * `tiers` gives each atom's evidence tier (for its prior).
 */
export function calibrate(tiers: Record<string, EvidenceTier>, outcomes: readonly Outcome[]): AtomStanding[] {
  const counts: Record<string, OutcomeCounts> = {};
  for (const o of outcomes) {
    if (!(o.atomId in tiers)) continue; // outcome for an unknown atom: ignored, never invents one
    const c = (counts[o.atomId] ??= { passes: 0, fails: 0 });
    if (o.passed) c.passes += 1;
    else c.fails += 1;
  }
  return calibrateCounts(tiers, counts);
}

/** Pass/fail tallies for one atom — the compact form of an outcome stream. */
export interface OutcomeCounts {
  passes: number;
  fails: number;
}

/**
 * Same rules as calibrate(), from pass/fail tallies. The learning harness
 * grades hundreds of thousands of atom firings, so it keeps counts rather
 * than one Outcome object per firing.
 */
export function calibrateCounts(
  tiers: Record<string, EvidenceTier>,
  counts: Readonly<Record<string, OutcomeCounts>>,
): AtomStanding[] {
  return Object.entries(tiers).map(([atomId, tier]) => {
    const c = counts[atomId] ?? { passes: 0, fails: 0 };
    const prior = priorFor(tier);
    const belief: Belief = { alpha: prior.alpha + c.passes, beta: prior.beta + c.fails };
    const n = c.passes + c.fails;
    const lb = lowerBound(belief);
    let status: AtomStanding["status"];
    // Review only when the evidence says the atom is failing (even its upper
    // bound is under the line) — uncertainty alone is "learning", not failure.
    if (n > 0 && upperBound(belief) < REVIEW_LINE) status = "review";
    else if (tier === "field_outcome") status = n >= PROMOTION.minJobs && lb >= PROMOTION.minLowerBound ? "promote" : "learning";
    else status = "trusted";
    return { atomId, belief, jobs: n, mean: mean(belief), lowerBound: lb, status };
  });
}
