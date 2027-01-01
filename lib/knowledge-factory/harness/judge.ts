/**
 * Learning harness — scoring and judges.
 *
 * Two different questions are kept apart on purpose:
 *   1. scoreAgainstExpert(): how good is a scope, measured against the hidden
 *      expert answer built from the job's TRUE facts. This is the yardstick
 *      for the held-out learning curve. No judge is involved.
 *   2. A Judge: what a reviewer looking at the same screen as the engine (the
 *      recorded facts and the scope) says about each line. The loop learns
 *      ONLY from judge verdicts. How often the judge agrees with the expert
 *      answer is reported separately, so a lenient or noisy judge cannot pass
 *      itself off as improvement.
 *
 * Judges:
 *   - ReferenceJudge ("reference-judge"): deterministic, rule-based expert
 *     oracle written from the atoms' own sources (expert.ts), with optional
 *     seeded noise. It is NOT Jev and its results are never labelled as Jev.
 *   - RandomJudge ("random-judge"): coin-flip verdicts, for the falsification
 *     test — a harness that "improves" under this judge is fooling itself.
 *   - JevJudge ("jev"): jev-judge.ts.
 */

import { evaluateCondition, type FactoryResult } from "../engine";
import type { JobFacts, Jurisdiction, Severity } from "../types";
import {
  EXPERT_RULES,
  expertAnswer,
  lineCatalogue,
  type CatalogueLine,
  type ExpertAnswer,
  type ExpertRule,
} from "./expert";
import { chance, makeRng, pick, subSeed } from "./rng";

export type JudgeName = "reference-judge" | "random-judge" | "jev";

/** What a judge is allowed to see — never the true facts or the expert answer. */
export interface JudgeJob {
  id: string;
  jurisdiction: Jurisdiction;
  facts: JobFacts;
}

export interface MissingFinding {
  itemType: string;
  description: string;
  severity: Severity;
  domain: CatalogueLine["domain"];
  sources: readonly string[];
}

export interface Judgement {
  judge: JudgeName;
  jobId: string;
  /** One verdict per scope line the engine produced (stop-work included). null = cannot tell. */
  lines: { itemType: string; warranted: boolean | null; p?: number }[];
  /** Lines the judge says the scope should have had. */
  missing: MissingFinding[];
  /** Clearance thresholds the judge checked. */
  thresholds: { itemType: string; correct: boolean }[];
  /** The judge's own overall grade where it gives one (Jev's score question), 0–1. */
  overall?: number;
}

export interface Judge {
  readonly name: JudgeName;
  judge(job: JudgeJob, result: FactoryResult): Promise<Judgement>;
  /** A judge that costs money: why it may not start this many more requests, or null. */
  budgetStop?(requests: number): string | null;
}

export interface JobScore {
  completeness: number;
  safety: number;
  thresholds: number;
  noFalseScope: number;
  composite: number;
  missing: string[];
  falseLines: string[];
}

export const SCORE_WEIGHTS = { completeness: 0.4, safety: 0.25, thresholds: 0.15, noFalseScope: 0.2 } as const;
const SEVERITY_WEIGHT: Record<Severity, number> = { stop_work: 3, required: 2, recommended: 1 };

function composite(s: Omit<JobScore, "composite" | "missing" | "falseLines">): number {
  return (
    SCORE_WEIGHTS.completeness * s.completeness +
    SCORE_WEIGHTS.safety * s.safety +
    SCORE_WEIGHTS.thresholds * s.thresholds +
    SCORE_WEIGHTS.noFalseScope * s.noFalseScope
  );
}

const outputItems = (r: FactoryResult) => [...r.stopWork, ...r.lines];

function thresholdsByItem(r: FactoryResult): Map<string, number[]> {
  const m = new Map<string, number[]>();
  for (const c of r.clearance) {
    if (c.threshold === undefined) continue;
    const xs = m.get(c.itemType) ?? [];
    if (!xs.includes(c.threshold)) xs.push(c.threshold);
    m.set(c.itemType, xs);
  }
  for (const xs of m.values()) xs.sort((a, b) => a - b);
  return m;
}

const sameSet = (a: number[], b: number[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Score a scope against the hidden expert answer.
 *   completeness  severity-weighted share of expert lines present; half credit
 *                 when the line depends on a fact that was not recorded and
 *                 the engine asked for it
 *   safety        expert stop-work items that the engine put first (stop-work),
 *                 half credit if present only as an ordinary line or asked for
 *   thresholds    expert clearance thresholds matched exactly (jurisdiction-correct)
 *   noFalseScope  share of engine lines the expert would also require
 */
export function scoreAgainstExpert(result: FactoryResult, answer: ExpertAnswer, observed: JobFacts): JobScore {
  const items = outputItems(result);
  const present = new Map(items.map((l) => [l.itemType, l]));
  const stopWork = new Set(result.stopWork.map((l) => l.itemType));
  const asked = new Set(result.questions.map((q) => q.fact));
  const askedFor = (deps: string[]) => deps.some((f) => observed[f] === undefined && asked.has(f));

  let wTotal = 0;
  let wGot = 0;
  let sTotal = 0;
  let sGot = 0;
  let tTotal = 0;
  let tGot = 0;
  const missing: string[] = [];
  const engineThresholds = thresholdsByItem(result);
  for (const line of answer.values()) {
    const w = SEVERITY_WEIGHT[line.severity];
    wTotal += w;
    const has = present.has(line.itemType);
    if (has) wGot += w;
    else if (askedFor(line.dependsOn)) wGot += w / 2;
    else missing.push(line.itemType);
    if (line.severity === "stop_work") {
      sTotal += 1;
      if (stopWork.has(line.itemType)) sGot += 1;
      else if (has || askedFor(line.dependsOn)) sGot += 0.5;
    }
    if (line.thresholds.length) {
      tTotal += 1;
      if (sameSet(engineThresholds.get(line.itemType) ?? [], line.thresholds)) tGot += 1;
    }
  }
  const falseLines = items.filter((l) => !answer.has(l.itemType)).map((l) => l.itemType);
  const s = {
    completeness: wTotal ? wGot / wTotal : 1,
    safety: sTotal ? sGot / sTotal : 1,
    thresholds: tTotal ? tGot / tTotal : 1,
    noFalseScope: items.length ? 1 - falseLines.length / items.length : 1,
  };
  return { ...s, composite: composite(s), missing, falseLines };
}

/** Score a scope from a judge's verdicts alone (the judge's view of the job). */
export function scoreFromJudgement(result: FactoryResult, j: Judgement): number {
  const sev = new Map(outputItems(result).map((l) => [l.itemType, l.severity]));
  let wTotal = 0;
  let wGot = 0;
  let falseN = 0;
  let decided = 0;
  for (const l of j.lines) {
    if (l.warranted === null) continue;
    decided += 1;
    if (l.warranted) {
      const w = SEVERITY_WEIGHT[sev.get(l.itemType) ?? "required"];
      wTotal += w;
      wGot += w;
    } else falseN += 1;
  }
  let sTotal = result.stopWork.length;
  let sGot = result.stopWork.length;
  for (const m of j.missing) {
    wTotal += SEVERITY_WEIGHT[m.severity];
    if (m.severity === "stop_work") sTotal += 1;
  }
  if (sTotal === 0) {
    sTotal = 1;
    sGot = 1;
  }
  const tTotal = j.thresholds.length;
  const s = {
    completeness: wTotal ? wGot / wTotal : 1,
    safety: sGot / sTotal,
    thresholds: tTotal ? j.thresholds.filter((t) => t.correct).length / tTotal : 1,
    noFalseScope: decided ? 1 - falseN / decided : 1,
  };
  return composite(s);
}

/**
 * How often the judge's verdicts match the hidden expert answer: each decided
 * line verdict and each "missing" finding is one call; it is right when the
 * expert answer (true facts) agrees.
 */
export function judgeAgreement(j: Judgement, answer: ExpertAnswer): { agree: number; total: number } {
  let agree = 0;
  let total = 0;
  for (const l of j.lines) {
    if (l.warranted === null) continue;
    total += 1;
    if (l.warranted === answer.has(l.itemType)) agree += 1;
  }
  for (const m of j.missing) {
    total += 1;
    if (answer.has(m.itemType)) agree += 1;
  }
  return { agree, total };
}

const CATALOGUE = lineCatalogue();
const CATALOGUE_BY_ITEM = new Map(CATALOGUE.map((c) => [c.itemType, c]));

function hashId(id: string): number {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619) >>> 0;
  return h;
}

function finding(itemType: string, fallbackDescription?: string): MissingFinding {
  const c = CATALOGUE_BY_ITEM.get(itemType);
  return {
    itemType,
    description: c?.description ?? fallbackDescription ?? itemType,
    severity: c?.severity ?? "required",
    domain: c?.domain ?? "cross_hazard",
    sources: c?.sources ?? ["trade.practice"],
  };
}

export interface ReferenceJudgeOptions {
  /** Probability of flipping each verdict / dropping a finding / adding a spurious one. Default 0. */
  noise?: number;
  seed?: number;
  rules?: readonly ExpertRule[];
}

/** Deterministic rule-based expert oracle. Sees only the recorded facts and the scope. */
export class ReferenceJudge implements Judge {
  readonly name = "reference-judge" as const;
  private readonly noise: number;
  private readonly seed: number;
  private readonly rules: readonly ExpertRule[];
  constructor(opts: ReferenceJudgeOptions = {}) {
    this.noise = opts.noise ?? 0;
    this.seed = opts.seed ?? 7;
    this.rules = opts.rules ?? EXPERT_RULES;
  }

  async judge(job: JudgeJob, result: FactoryResult): Promise<Judgement> {
    return this.judgeSync(job, result);
  }

  judgeSync(job: JudgeJob, result: FactoryResult): Judgement {
    const rng = makeRng(subSeed(this.seed, hashId(job.id)));
    const seen = expertAnswer(job.facts, job.jurisdiction, this.rules);
    const undecidable = new Set(
      this.rules
        .filter((r) => r.jurisdictions.includes(job.jurisdiction) && evaluateCondition(r.when, job.facts).value === null)
        .map((r) => r.itemType),
    );
    const flip = (v: boolean) => (this.noise > 0 && chance(rng, this.noise) ? !v : v);

    const items = outputItems(result);
    const present = new Set(items.map((l) => l.itemType));
    const lines = items.map((l) => {
      if (seen.has(l.itemType)) return { itemType: l.itemType, warranted: flip(true) };
      if (undecidable.has(l.itemType)) return { itemType: l.itemType, warranted: null };
      return { itemType: l.itemType, warranted: flip(false) };
    });

    const missing: MissingFinding[] = [];
    for (const line of seen.values()) {
      if (present.has(line.itemType)) continue;
      if (this.noise > 0 && chance(rng, this.noise)) continue; // judge overlooked it
      missing.push(finding(line.itemType, line.description));
    }
    if (this.noise > 0 && chance(rng, this.noise)) {
      const pool = CATALOGUE.filter(
        (c) => c.jurisdictions.includes(job.jurisdiction) && !present.has(c.itemType) && !seen.has(c.itemType),
      );
      if (pool.length) missing.push(finding(pick(rng, pool).itemType));
    }

    const engineThresholds = thresholdsByItem(result);
    const thresholds: Judgement["thresholds"] = [];
    for (const [itemType, xs] of engineThresholds) {
      const want = seen.get(itemType);
      if (!want || !want.thresholds.length) continue;
      thresholds.push({ itemType, correct: flip(sameSet(xs, want.thresholds)) });
    }
    return { judge: this.name, jobId: job.id, lines, missing, thresholds };
  }
}

/** Coin-flip judge for the falsification test. */
export class RandomJudge implements Judge {
  readonly name = "random-judge" as const;
  constructor(private readonly seed = 13, private readonly missingRate = 0.05) {}
  async judge(job: JudgeJob, result: FactoryResult): Promise<Judgement> {
    const rng = makeRng(subSeed(this.seed, hashId(job.id)));
    const items = outputItems(result);
    const present = new Set(items.map((l) => l.itemType));
    return {
      judge: this.name,
      jobId: job.id,
      lines: items.map((l) => ({ itemType: l.itemType, warranted: rng() < 0.5 })),
      missing: CATALOGUE.filter(
        (c) => c.jurisdictions.includes(job.jurisdiction) && !present.has(c.itemType) && rng() < this.missingRate,
      ).map((c) => finding(c.itemType)),
      thresholds: [...thresholdsByItem(result).keys()].map((itemType) => ({ itemType, correct: rng() < 0.5 })),
    };
  }
}

export { CATALOGUE as JUDGE_CATALOGUE };
