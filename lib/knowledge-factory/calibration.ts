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
  const beliefs = new Map<string, Belief>();
  const jobs = new Map<string, number>();
  for (const [id, tier] of Object.entries(tiers)) beliefs.set(id, priorFor(tier));

  for (const o of outcomes) {
    const b = beliefs.get(o.atomId);
    if (!b) continue; // outcome for an unknown atom: ignored, never invents one
    beliefs.set(o.atomId, update(b, o.passed));
    jobs.set(o.atomId, (jobs.get(o.atomId) ?? 0) + 1);
  }

  return [...beliefs.entries()].map(([atomId, belief]) => {
    const n = jobs.get(atomId) ?? 0;
    const lb = lowerBound(belief);
    const tier = tiers[atomId];
    let status: AtomStanding["status"];
    // Review only when the evidence says the atom is failing (even its upper
    // bound is under the line) — uncertainty alone is "learning", not failure.
    if (n > 0 && upperBound(belief) < REVIEW_LINE) status = "review";
    else if (tier === "field_outcome") status = n >= PROMOTION.minJobs && lb >= PROMOTION.minLowerBound ? "promote" : "learning";
    else status = "trusted";
    return { atomId, belief, jobs: n, mean: mean(belief), lowerBound: lb, status };
  });
}
