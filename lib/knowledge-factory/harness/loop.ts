/**
 * Learning harness — the loop.
 *
 *   for each round (default 10 × 10,000 jobs = 100,000):
 *     1. generate fresh fictional training jobs (new seed each round);
 *     2. run them through the SHADOW engine: served atoms + candidates;
 *     3. the judge scores every result (completeness, safety-first order,
 *        jurisdiction-correct thresholds, no false scope);
 *     4. verdicts become calibration outcomes per fired atom (Beta beliefs,
 *        calibration.ts rules) and ranked gap findings;
 *     5. candidates that earned promotion (≥ 20 jobs, lower bound ≥ 0.85) are
 *        served from the next round; failing ones are rejected; failing
 *        shipped atoms are flagged for a hygienist, never changed;
 *     6. new proposals are learned from this round's verdicts and validated;
 *     7. the SERVED engine is scored on a fixed held-out set — never trained
 *       on — against the hidden expert answer. That number is the curve.
 *   Stop early per the ten-x ratchet: gain < 2% two rounds running.
 *
 * Pure: no file or network access here. The CLI supplies the judge and a
 * checkpoint callback, so a run can stop at a call cap and resume.
 */

import { ALL_ATOMS } from "../atoms";
import { calibrateCounts, type AtomStanding, type OutcomeCounts } from "../calibration";
import { runKnowledgeFactory, type FactoryResult } from "../engine";
import { HAZARD_DOMAINS, type EvidenceTier, type HazardDomain, type KnowledgeAtom } from "../types";
import { generateJob, type GeneratorOptions, type SyntheticJob } from "./generator";
import { judgeAgreement, scoreAgainstExpert, scoreFromJudgement, type Judge, type Judgement } from "./judge";
import { learnProposals, rankGaps, type GapFinding, type JudgedRecord, type Proposal } from "./learner";
import { subSeed } from "./rng";

export interface LoopOptions {
  seed?: number;
  rounds?: number;
  jobsPerRound?: number;
  holdoutSize?: number;
  /** Stop when held-out gain < minGain for `patience` rounds running. Default on. */
  earlyStop?: boolean;
  minGain?: number;
  patience?: number;
  /** Judge calls allowed in this run (resume continues from the checkpoint). */
  maxJudgeCalls?: number;
  concurrency?: number;
  generator?: GeneratorOptions;
  /** Abort a round when more than this share of judge calls fail. Default 0.2. */
  maxJudgeFailureRate?: number;
  checkpointEvery?: number;
  /** The engine the run starts from. Default: the shipped atoms (ALL_ATOMS). */
  baseAtoms?: readonly KnowledgeAtom[];
}

export interface Candidate {
  proposal: Proposal;
  proposedRound: number;
  status: "candidate" | "promoted" | "rejected";
  decidedRound?: number;
}

export interface HeldOutMetrics {
  jobs: number;
  composite: number;
  completeness: number;
  safety: number;
  thresholds: number;
  noFalseScope: number;
  perfectRate: number;
  byDomain: Record<string, number>;
}

export interface RoundMetrics {
  round: number;
  judge: string;
  jobsJudgedTotal: number;
  heldOut: HeldOutMetrics;
  gainVsPrevious: number;
  gainVsBaseline: number;
  training?: {
    jobs: number;
    truthComposite: number;
    judgeComposite: number;
    judgeAgreement: number;
    judgeScoreAbsError: number;
    judgeFailures: number;
  };
  learning?: {
    proposed: number;
    proposalsRejectedByValidation: number;
    promoted: number;
    rejected: number;
    servedLearned: number;
    candidatesLearning: number;
    flaggedForReview: string[];
  };
  topGaps?: GapFinding[];
}

export interface LoopState {
  version: 1;
  seed: number;
  judge: string;
  roundsDone: number;
  judgeCalls: number;
  candidates: Candidate[];
  counts: Record<string, OutcomeCounts>;
  metrics: RoundMetrics[];
  stopReason?: string;
  /** Mid-round progress, for resuming after a cap or a crash. */
  partial?: { round: number; processed: number; acc: RoundAccumulator };
}

interface RoundAccumulator {
  records: JudgedRecord[];
  counts: Record<string, OutcomeCounts>;
  truthSum: number;
  judgeSum: number;
  agree: number;
  agreeTotal: number;
  absErr: number;
  judged: number;
  failures: number;
}

const newAcc = (): RoundAccumulator => ({
  records: [],
  counts: {},
  truthSum: 0,
  judgeSum: 0,
  agree: 0,
  agreeTotal: 0,
  absErr: 0,
  judged: 0,
  failures: 0,
});

export const HOLDOUT_SEED_SALT = 999_983;

/** The atoms the engine actually serves after the given candidate decisions. */
export function servedAtoms(candidates: readonly Candidate[], base: readonly KnowledgeAtom[] = ALL_ATOMS): KnowledgeAtom[] {
  let served = base.map((a) => ({ ...a }));
  for (const c of candidates) {
    if (c.status !== "promoted") continue;
    const p = c.proposal;
    if (p.kind === "revision" && p.replaces) {
      served = served
        .map((a) => (a.id === p.replaces ? { ...a, jurisdictions: a.jurisdictions.filter((j) => j !== p.jurisdiction) } : a))
        .filter((a) => a.jurisdictions.length > 0);
    }
    served.push(p.atom);
  }
  return served;
}

function tiersOf(atoms: readonly KnowledgeAtom[]): Record<string, EvidenceTier> {
  return Object.fromEntries(atoms.map((a) => [a.id, a.tier]));
}

function addCount(counts: Record<string, OutcomeCounts>, id: string, passed: boolean) {
  const c = (counts[id] ??= { passes: 0, fails: 0 });
  if (passed) c.passes += 1;
  else c.fails += 1;
}

/**
 * Outcomes for the atoms that fired, from the judge's verdicts.
 *
 * `marginalOnly` holds candidate NEW atoms: they are graded only on jobs where
 * no other atom produced the same line, i.e. on what they add. Otherwise a
 * learned atom that merely duplicates a correct shipped line would earn
 * promotion on that line's credit.
 */
export function outcomesFrom(
  result: FactoryResult,
  j: Judgement,
  atoms: ReadonlyMap<string, KnowledgeAtom>,
  marginalOnly: ReadonlySet<string> = new Set(),
): { atomId: string; passed: boolean }[] {
  const verdict = new Map(j.lines.map((l) => [l.itemType, l.warranted]));
  const thr = new Map(j.thresholds.map((t) => [t.itemType, t.correct]));
  const out: { atomId: string; passed: boolean }[] = [];
  for (const id of result.firedAtomIds) {
    const a = atoms.get(id);
    if (!a) continue;
    if (
      marginalOnly.has(id) &&
      result.firedAtomIds.some((o) => o !== id && !marginalOnly.has(o) && atoms.get(o)?.action.itemType === a.action.itemType)
    )
      continue;
    const v = verdict.get(a.action.itemType);
    if (v === null || v === undefined) continue;
    let passed = v;
    if (passed && a.verification?.threshold !== undefined && thr.get(a.action.itemType) === false) passed = false;
    out.push({ atomId: id, passed });
  }
  return out;
}

export function evaluateHeldOut(atoms: readonly KnowledgeAtom[], seed: number, size: number, gen: GeneratorOptions = {}): HeldOutMetrics {
  const sums = { composite: 0, completeness: 0, safety: 0, thresholds: 0, noFalseScope: 0, perfect: 0 };
  const dom: Record<string, { s: number; n: number }> = {};
  const hs = subSeed(seed, HOLDOUT_SEED_SALT);
  for (let i = 0; i < size; i++) {
    const job = generateJob(hs, i, gen);
    const r = runKnowledgeFactory(job.facts, job.jurisdiction, atoms);
    const s = scoreAgainstExpert(r, job.expert, job.facts);
    sums.composite += s.composite;
    sums.completeness += s.completeness;
    sums.safety += s.safety;
    sums.thresholds += s.thresholds;
    sums.noFalseScope += s.noFalseScope;
    if (s.composite >= 0.9999) sums.perfect += 1;
    const d = (dom[job.primary] ??= { s: 0, n: 0 });
    d.s += s.composite;
    d.n += 1;
  }
  const n = Math.max(1, size);
  const byDomain: Record<string, number> = {};
  for (const d of HAZARD_DOMAINS as readonly HazardDomain[]) byDomain[d] = dom[d] ? dom[d].s / dom[d].n : NaN;
  return {
    jobs: size,
    composite: sums.composite / n,
    completeness: sums.completeness / n,
    safety: sums.safety / n,
    thresholds: sums.thresholds / n,
    noFalseScope: sums.noFalseScope / n,
    perfectRate: sums.perfect / n,
    byDomain,
  };
}

const DEFAULTS = {
  seed: 20261220,
  rounds: 10,
  jobsPerRound: 10_000,
  holdoutSize: 5_000,
  earlyStop: true,
  minGain: 0.02,
  patience: 2,
  maxJudgeCalls: Number.POSITIVE_INFINITY,
  concurrency: 1,
  maxJudgeFailureRate: 0.2,
  checkpointEvery: 1000,
};

export function initialState(judge: string, seed: number): LoopState {
  return { version: 1, seed, judge, roundsDone: 0, judgeCalls: 0, candidates: [], counts: {}, metrics: [] };
}

export interface LoopHooks {
  onCheckpoint?: (s: LoopState) => void | Promise<void>;
  onProgress?: (msg: string) => void;
}

export async function runLearningLoop(judge: Judge, options: LoopOptions = {}, resume?: LoopState, hooks: LoopHooks = {}): Promise<LoopState> {
  const o = { ...DEFAULTS, ...options };
  const gen = o.generator ?? {};
  const state: LoopState = resume ?? initialState(judge.name, o.seed);
  if (state.judge !== judge.name) throw new Error(`Checkpoint was made with ${state.judge}; refusing to continue it with ${judge.name}`);
  const log = hooks.onProgress ?? (() => {});
  const base = options.baseAtoms ?? ALL_ATOMS;
  let callsThisRun = 0;

  if (state.metrics.length === 0) {
    const h = evaluateHeldOut(base, state.seed, o.holdoutSize, gen);
    state.metrics.push({ round: 0, judge: judge.name, jobsJudgedTotal: 0, heldOut: h, gainVsPrevious: 0, gainVsBaseline: 0 });
    log(`baseline held-out composite ${(h.composite * 100).toFixed(2)}%`);
  }

  while (state.roundsDone < o.rounds) {
    const round = state.roundsDone + 1;
    const partial = state.partial?.round === round ? state.partial : undefined;
    const acc = partial?.acc ?? newAcc();
    let processed = partial?.processed ?? 0;

    const served = servedAtoms(state.candidates, base);
    const active = state.candidates.filter((c) => c.status === "candidate").map((c) => c.proposal.atom);
    const marginal = new Set(
      state.candidates.filter((c) => c.status === "candidate" && c.proposal.kind === "new").map((c) => c.proposal.atom.id),
    );
    const shadow = [...served, ...active];
    const byId = new Map(shadow.map((a) => [a.id, a]));
    const trainSeed = subSeed(state.seed, round);

    const judgeOne = async (job: SyntheticJob) => {
      const result = runKnowledgeFactory(job.facts, job.jurisdiction, shadow);
      let j: Judgement;
      try {
        j = await judge.judge({ id: job.id, jurisdiction: job.jurisdiction, facts: job.facts }, result);
      } catch {
        acc.failures += 1;
        return;
      }
      const truth = scoreAgainstExpert(result, job.expert, job.facts);
      const js = j.overall ?? scoreFromJudgement(result, j);
      acc.truthSum += truth.composite;
      acc.judgeSum += js;
      acc.absErr += Math.abs(js - truth.composite);
      const ag = judgeAgreement(j, job.expert);
      acc.agree += ag.agree;
      acc.agreeTotal += ag.total;
      acc.judged += 1;
      for (const oc of outcomesFrom(result, j, byId, marginal)) addCount(acc.counts, oc.atomId, oc.passed);
      acc.records.push({
        jurisdiction: job.jurisdiction,
        facts: job.facts,
        required: [...j.lines.filter((l) => l.warranted === true).map((l) => l.itemType), ...j.missing.map((m) => m.itemType)],
        unwarranted: j.lines.filter((l) => l.warranted === false).map((l) => l.itemType),
        missing: j.missing,
        fired: result.firedAtomIds,
      });
    };

    let budgetStop: string | null = null;
    while (processed < o.jobsPerRound) {
      if (callsThisRun >= o.maxJudgeCalls) break;
      const n = Math.min(o.concurrency, o.jobsPerRound - processed, o.maxJudgeCalls - callsThisRun);
      budgetStop = judge.budgetStop?.(n) ?? null;
      if (budgetStop) break;
      const batch = Array.from({ length: n }, (_, k) => generateJob(trainSeed, processed + k, gen));
      await Promise.all(batch.map(judgeOne));
      processed += n;
      callsThisRun += n;
      state.judgeCalls += n;
      if (processed >= 50 && acc.failures / processed > o.maxJudgeFailureRate) {
        state.partial = undefined;
        state.stopReason = `judge failing (${acc.failures} of ${processed} calls in round ${round}); stopped closed, nothing learned from this round`;
        await hooks.onCheckpoint?.(state);
        return state;
      }
      if (processed % o.checkpointEvery < n && processed < o.jobsPerRound) {
        state.partial = { round, processed, acc };
        await hooks.onCheckpoint?.(state);
      }
    }
    if (processed < o.jobsPerRound) {
      state.partial = { round, processed, acc };
      state.stopReason = `${budgetStop ?? `judge call cap (${o.maxJudgeCalls})`} reached mid-round ${round}; resume from checkpoint`;
      await hooks.onCheckpoint?.(state);
      break;
    }

    // ── calibrate: cumulative counts, calibration.ts rules ──
    for (const [id, c] of Object.entries(acc.counts)) {
      const t = (state.counts[id] ??= { passes: 0, fails: 0 });
      t.passes += c.passes;
      t.fails += c.fails;
    }
    const standings = new Map<string, AtomStanding>(calibrateCounts(tiersOf(shadow), state.counts).map((s) => [s.atomId, s]));
    let promoted = 0;
    let rejected = 0;
    for (const c of state.candidates) {
      if (c.status !== "candidate") continue;
      const s = standings.get(c.proposal.atom.id);
      if (s?.status === "promote") {
        c.status = "promoted";
        c.decidedRound = round;
        promoted += 1;
      } else if (s?.status === "review") {
        c.status = "rejected";
        c.decidedRound = round;
        rejected += 1;
      }
    }
    const flagged = [...standings.values()].filter((s) => s.status === "review" && served.some((a) => a.id === s.atomId)).map((s) => s.atomId);

    // ── learn: proposals from this round's verdicts ──
    const blocked = new Set<string>();
    for (const c of state.candidates) {
      if (c.status === "rejected") continue;
      const p = c.proposal;
      blocked.add(p.kind === "new" ? `${p.jurisdiction}|${p.itemType}` : `${p.jurisdiction}|${p.replaces}`);
    }
    const nowServed = servedAtoms(state.candidates, base);
    const taken = state.candidates.map((c) => c.proposal.atom);
    const learned = learnProposals(acc.records, nowServed, taken, blocked, { round });
    for (const p of learned.proposals) state.candidates.push({ proposal: p, proposedRound: round, status: "candidate" });

    // ── held-out: the served engine against the hidden expert answer ──
    const h = evaluateHeldOut(servedAtoms(state.candidates, base), state.seed, o.holdoutSize, gen);
    const prev = state.metrics[state.metrics.length - 1].heldOut.composite;
    const baseline = state.metrics[0].heldOut.composite;
    const metrics: RoundMetrics = {
      round,
      judge: judge.name,
      jobsJudgedTotal: (state.metrics[state.metrics.length - 1].jobsJudgedTotal ?? 0) + acc.judged,
      heldOut: h,
      gainVsPrevious: prev ? (h.composite - prev) / prev : 0,
      gainVsBaseline: baseline ? (h.composite - baseline) / baseline : 0,
      training: {
        jobs: acc.judged,
        truthComposite: acc.truthSum / Math.max(1, acc.judged),
        judgeComposite: acc.judgeSum / Math.max(1, acc.judged),
        judgeAgreement: acc.agree / Math.max(1, acc.agreeTotal),
        judgeScoreAbsError: acc.absErr / Math.max(1, acc.judged),
        judgeFailures: acc.failures,
      },
      learning: {
        proposed: learned.proposals.length,
        proposalsRejectedByValidation: learned.rejected.length,
        promoted,
        rejected,
        servedLearned: state.candidates.filter((c) => c.status === "promoted").length,
        candidatesLearning: state.candidates.filter((c) => c.status === "candidate").length,
        flaggedForReview: flagged,
      },
      topGaps: rankGaps(acc.records, shadow).slice(0, 12),
    };
    state.metrics.push(metrics);
    state.roundsDone = round;
    state.partial = undefined;
    log(
      `round ${round}: held-out ${(h.composite * 100).toFixed(2)}% (gain ${(metrics.gainVsPrevious * 100).toFixed(2)}%), ` +
        `promoted ${promoted}, proposed ${learned.proposals.length}, judge agreement ${(metrics.training!.judgeAgreement * 100).toFixed(1)}%`,
    );
    await hooks.onCheckpoint?.(state);

    if (o.earlyStop && state.metrics.length > o.patience + 1) {
      const recent = state.metrics.slice(-o.patience);
      if (recent.every((m) => m.gainVsPrevious < o.minGain) && round >= o.patience + 1) {
        state.stopReason = `ten-x ratchet: held-out gain under ${o.minGain * 100}% for ${o.patience} rounds running`;
        break;
      }
    }
  }
  if (state.roundsDone >= o.rounds && !state.stopReason) state.stopReason = `completed ${o.rounds} rounds`;
  return state;
}

/** Learning curve as CSV (one row per round, round 0 = shipped engine). */
export function learningCurveCsv(metrics: readonly RoundMetrics[]): string {
  const head = [
    "round",
    "judge",
    "jobs_judged_total",
    "heldout_composite",
    "heldout_completeness",
    "heldout_safety",
    "heldout_thresholds",
    "heldout_no_false_scope",
    "heldout_perfect_rate",
    "gain_vs_previous",
    "gain_vs_baseline",
    "judge_agreement",
    "judge_score_abs_error",
    "promoted",
    "served_learned",
    "flagged_for_review",
  ];
  const f = (x: number | undefined) => (x === undefined || Number.isNaN(x) ? "" : x.toFixed(4));
  const rows = metrics.map((m) =>
    [
      m.round,
      m.judge,
      m.jobsJudgedTotal,
      f(m.heldOut.composite),
      f(m.heldOut.completeness),
      f(m.heldOut.safety),
      f(m.heldOut.thresholds),
      f(m.heldOut.noFalseScope),
      f(m.heldOut.perfectRate),
      f(m.gainVsPrevious),
      f(m.gainVsBaseline),
      f(m.training?.judgeAgreement),
      f(m.training?.judgeScoreAbsError),
      m.learning?.promoted ?? 0,
      m.learning?.servedLearned ?? 0,
      m.learning?.flaggedForReview.length ?? 0,
    ].join(","),
  );
  return [head.join(","), ...rows].join("\n") + "\n";
}
