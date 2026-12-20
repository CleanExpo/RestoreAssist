/**
 * Learning harness — from judge verdicts to proposals.
 *
 * Input: one compact record per judged job (recorded facts + which lines the
 * judge said were required, which it said were not warranted).
 * Output, as DATA, never as edited source:
 *   - ranked gap findings: lines judges keep saying are missing, lines they
 *     keep saying are not warranted;
 *   - proposals: a new field_outcome atom for a missing line, or a narrower
 *     version of an atom that adds false lines. Each proposal's trigger is
 *     learned by greedy rule induction (smallest conjunction of fact tests that
 *     separates "judge required it" from "judge did not"; since round 2 a
 *     second OR-ed conjunction may cover what the first misses) and must pass
 *     deterministic validation before it can even be shadow-tested.
 *
 * Safety rules the learner will not break:
 *   - never proposes narrowing a stop-work atom or a government-tier atom
 *     (those go to the hygienist review list instead);
 *   - never learns a test on yearBuilt: regulatory years come only from the
 *     regulatory registry;
 *   - only facts in the question bank, only registered sources.
 */

import { evaluateCondition } from "../engine";
import { FACTS } from "../facts";
import { SOURCES } from "../sources";
import type { Condition, HazardDomain, JobFacts, Jurisdiction, KnowledgeAtom, Severity } from "../types";
import { factsIn } from "./expert";
import type { MissingFinding } from "./judge";

export interface JudgedRecord {
  jurisdiction: Jurisdiction;
  facts: JobFacts;
  /** itemTypes the judge said the job needs (present and warranted, or missing). */
  required: string[];
  /** itemTypes present that the judge said were not warranted. */
  unwarranted: string[];
  /** Missing findings, by itemType. */
  missing: MissingFinding[];
  /** Atoms that fired on this job. */
  fired: string[];
}

export interface GapFinding {
  kind: "missing" | "not_warranted";
  itemType: string;
  jurisdiction: Jurisdiction;
  jobs: number;
  share: number;
  severity: Severity;
  /** For not_warranted: the atoms that produced the line. */
  atomIds?: string[];
}

export interface Proposal {
  kind: "new" | "revision";
  atom: KnowledgeAtom;
  replaces?: string;
  itemType: string;
  jurisdiction: Jurisdiction;
  evidence: { support: number; precision: number; recall: number; basePrecision?: number };
}

export interface LearnerOptions {
  minSupport?: number;
  minPrecision?: number;
  minRecallNew?: number;
  minRecallRevision?: number;
  maxLiterals?: number;
  /** Conjunctive clauses OR-ed together in one trigger (1 = AND rules only). Default 2. */
  maxClauses?: number;
  /** A second clause must add at least this many judged-required jobs the first missed. */
  minClauseSupport?: number;
  round?: number;
}

type Lit = Condition & { fact: string };

const LEARNABLE_FACTS = Object.values(FACTS).filter((f) => f.key !== "yearBuilt");
const SEV: Record<Severity, number> = { stop_work: 3, required: 2, recommended: 1 };

export function rankGaps(records: readonly JudgedRecord[], atoms: readonly KnowledgeAtom[]): GapFinding[] {
  const perJ: Record<Jurisdiction, number> = { AU: 0, NZ: 0 };
  const miss = new Map<string, { n: number; sev: Severity }>();
  const bad = new Map<string, { n: number; atoms: Set<string> }>();
  const itemOf = new Map(atoms.map((a) => [a.id, a.action.itemType]));
  for (const r of records) {
    perJ[r.jurisdiction] += 1;
    for (const m of r.missing) {
      const k = `${r.jurisdiction}|${m.itemType}`;
      const e = miss.get(k) ?? { n: 0, sev: m.severity };
      e.n += 1;
      miss.set(k, e);
    }
    for (const it of r.unwarranted) {
      const k = `${r.jurisdiction}|${it}`;
      const e = bad.get(k) ?? { n: 0, atoms: new Set<string>() };
      e.n += 1;
      for (const id of r.fired) if (itemOf.get(id) === it) e.atoms.add(id);
      bad.set(k, e);
    }
  }
  const out: GapFinding[] = [];
  for (const [k, e] of miss) {
    const [j, itemType] = k.split("|") as [Jurisdiction, string];
    out.push({ kind: "missing", itemType, jurisdiction: j, jobs: e.n, share: e.n / Math.max(1, perJ[j]), severity: e.sev });
  }
  for (const [k, e] of bad) {
    const [j, itemType] = k.split("|") as [Jurisdiction, string];
    out.push({ kind: "not_warranted", itemType, jurisdiction: j, jobs: e.n, share: e.n / Math.max(1, perJ[j]), severity: "required", atomIds: [...e.atoms].sort() });
  }
  return out.sort((a, b) => SEV[b.severity] * b.jobs - SEV[a.severity] * a.jobs || a.itemType.localeCompare(b.itemType));
}

/** Candidate fact tests for this batch of records. */
export function candidateLiterals(records: readonly JudgedRecord[]): Lit[] {
  const lits: Lit[] = [];
  for (const f of LEARNABLE_FACTS) {
    if (f.type === "boolean") {
      lits.push({ fact: f.key, op: "truthy" }, { fact: f.key, op: "eq", value: false });
    } else if (f.type === "enum" && f.options) {
      for (const o of f.options) lits.push({ fact: f.key, op: "eq", value: o });
      for (let i = 0; i < f.options.length; i++)
        for (let k = i + 1; k < f.options.length; k++)
          if (f.options.length > 2) lits.push({ fact: f.key, op: "in", value: [f.options[i], f.options[k]] });
    } else if (f.type === "number") {
      const vals = new Set<number>();
      for (const r of records) {
        const v = r.facts[f.key];
        if (typeof v === "number" && Number.isFinite(v)) vals.add(v);
      }
      let xs = [...vals].sort((a, b) => a - b);
      if (xs.length > 150) xs = Array.from({ length: 19 }, (_, i) => xs[Math.floor(((i + 1) / 20) * xs.length)]);
      for (const x of xs) lits.push({ fact: f.key, op: "gt", value: x }, { fact: f.key, op: "lte", value: x });
    }
  }
  return lits;
}

interface Induced {
  literals: Lit[];
  precision: number;
  recall: number;
  tp: number;
}

/**
 * Greedy conjunction. Each step adds the fact test that removes the most
 * judged-false firings net of judged-true firings it would also lose, while
 * recall stays ≥ minRecall. A test is only accepted when it clearly earns its
 * place — it removes at least `minFpRemoved` and at least a fifth of the
 * remaining false firings, and at least three false firings for every true
 * one it loses — so judge noise cannot buy a literal (no overfitting to
 * chance). `truth[l][i]` is 1 when literal l is true for record i.
 */
export function induce(
  pos: readonly number[],
  neg: readonly number[],
  truth: readonly Uint8Array[],
  lits: readonly Lit[],
  minRecall: number,
  maxLiterals: number,
  minFpRemoved = 5,
): Induced {
  let cur = new Uint8Array(truth[0]?.length ?? 0).fill(1);
  const count = (mask: Uint8Array, idx: readonly number[]) => idx.reduce((s, i) => s + mask[i], 0);
  let tp = count(cur, pos);
  let fp = count(cur, neg);
  const chosen: number[] = [];
  for (let step = 0; step < maxLiterals && fp > 0; step++) {
    let best = -1;
    let bestNet = 0;
    for (let l = 0; l < lits.length; l++) {
      if (chosen.includes(l)) continue;
      const t = truth[l];
      let ltp = 0;
      for (const i of pos) ltp += cur[i] & t[i];
      if (ltp / Math.max(1, pos.length) < minRecall) continue;
      let lfp = 0;
      for (const i of neg) lfp += cur[i] & t[i];
      const fpRemoved = fp - lfp;
      const tpRemoved = tp - ltp;
      if (fpRemoved < Math.max(minFpRemoved, 0.2 * fp) || fpRemoved < 3 * tpRemoved) continue;
      const net = fpRemoved - tpRemoved;
      if (net > bestNet) {
        best = l;
        bestNet = net;
      }
    }
    if (best < 0) break;
    chosen.push(best);
    const t = truth[best];
    cur = cur.map((v, i) => v & t[i]);
    tp = count(cur, pos);
    fp = count(cur, neg);
  }
  // Refit: greedy order is myopic (a high threshold can be picked first to
  // shed false firings a later test would have shed anyway). Re-choose each
  // test on the same fact with the others held fixed, maximising tp − fp.
  for (let k = 0; k < chosen.length; k++) {
    const others = new Uint8Array(cur.length).fill(1);
    chosen.forEach((l, i) => {
      if (i !== k) for (let r = 0; r < others.length; r++) others[r] &= truth[l][r];
    });
    const fact = lits[chosen[k]].fact;
    let bestL = chosen[k];
    let bestNet = -Infinity;
    for (let l = 0; l < lits.length; l++) {
      if (lits[l].fact !== fact) continue;
      let ltp = 0;
      let lfp = 0;
      for (const i of pos) ltp += others[i] & truth[l][i];
      for (const i of neg) lfp += others[i] & truth[l][i];
      if (ltp / Math.max(1, pos.length) < minRecall) continue;
      if (ltp - lfp > bestNet) {
        bestNet = ltp - lfp;
        bestL = l;
      }
    }
    chosen[k] = bestL;
  }
  cur = new Uint8Array(cur.length).fill(1);
  for (const l of chosen) for (let r = 0; r < cur.length; r++) cur[r] &= truth[l][r];
  tp = count(cur, pos);
  fp = count(cur, neg);
  return {
    literals: chosen.map((l) => lits[l]),
    precision: tp + fp ? tp / (tp + fp) : 0,
    recall: pos.length ? tp / pos.length : 0,
    tp,
  };
}

export interface InducedDnf {
  /** Each clause is a conjunction; the trigger is their OR. */
  clauses: Lit[][];
  precision: number;
  recall: number;
  tp: number;
}

function maskOf(literals: readonly Lit[], truth: readonly Uint8Array[], lits: readonly Lit[], n: number): Uint8Array {
  const m = new Uint8Array(n).fill(1);
  for (const l of literals) {
    const t = truth[lits.indexOf(l)];
    for (let r = 0; r < n; r++) m[r] &= t[r];
  }
  return m;
}

/**
 * Disjunction of up to `maxClauses` conjunctions (round 2, 21/12/2026).
 *
 * Clause 1 is the greedy conjunction above. A second clause is induced only on
 * the judged-required jobs clause 1 misses, against every judged-not-required
 * job clause 1 does not already fire on, and is kept only when it passes the
 * same kind of gates as a literal: it adds at least `minClauseSupport`
 * required jobs, its own precision on what it adds is at least
 * `minPrecision`, it adds at least three required jobs for every not-required
 * one, and the whole trigger still meets `minPrecision`. That is what stops a
 * second clause from being bought with judge noise: noisy "required" verdicts
 * are scattered across the fact space, so no conjunction collects ten of them
 * at 90% precision.
 */
export function induceDnf(
  pos: readonly number[],
  neg: readonly number[],
  truth: readonly Uint8Array[],
  lits: readonly Lit[],
  o: { minRecall: number; maxLiterals: number; maxClauses: number; minClauseSupport: number; minPrecision: number },
): InducedDnf {
  const n = truth[0]?.length ?? 0;
  const first = induce(pos, neg, truth, lits, o.minRecall, o.maxLiterals);
  const out: InducedDnf = { clauses: first.literals.length ? [first.literals] : [], precision: first.precision, recall: first.recall, tp: first.tp };
  if (!first.literals.length) return out;
  let covered = maskOf(first.literals, truth, lits, n);
  for (let c = 1; c < o.maxClauses; c++) {
    const restPos = pos.filter((i) => !covered[i]);
    const restNeg = neg.filter((i) => !covered[i]);
    if (restPos.length < o.minClauseSupport) break;
    // Recall inside the residue: the clause must keep most of what is left.
    const next = induce(restPos, restNeg, truth, lits, Math.min(o.minRecall, 0.6), o.maxLiterals);
    if (!next.literals.length) break;
    const m = maskOf(next.literals, truth, lits, n);
    let addTp = 0;
    let addFp = 0;
    for (const i of restPos) addTp += m[i];
    for (const i of restNeg) addFp += m[i];
    if (addTp < o.minClauseSupport || addTp / Math.max(1, addTp + addFp) < o.minPrecision || addTp < 3 * addFp) break;
    const merged = covered.map((v, i) => v | m[i]);
    let tp = 0;
    let fp = 0;
    for (const i of pos) tp += merged[i];
    for (const i of neg) fp += merged[i];
    const precision = tp + fp ? tp / (tp + fp) : 0;
    if (precision < o.minPrecision) break;
    out.clauses.push(next.literals);
    out.precision = precision;
    out.recall = pos.length ? tp / pos.length : 0;
    out.tp = tp;
    covered = merged;
  }
  return out;
}

const litKey = (l: Lit) => JSON.stringify(l);

/**
 * Write a DNF as a Condition. Tests shared by every clause are pulled out, so
 * (A and B) or (A and C) reads as A and (B or C).
 */
export function dnfToCondition(clauses: readonly (readonly Lit[])[]): Condition {
  if (clauses.length === 1) return clauses[0].length === 1 ? clauses[0][0] : { all: clauses[0] };
  const shared = clauses[0].filter((l) => clauses.every((c) => c.some((x) => litKey(x) === litKey(l))));
  const sharedKeys = new Set(shared.map(litKey));
  const rest = clauses.map((c) => c.filter((l) => !sharedKeys.has(litKey(l))));
  if (rest.some((r) => r.length === 0)) return shared.length === 1 ? shared[0] : { all: shared };
  const branch: Condition = { any: rest.map((r) => (r.length === 1 ? r[0] : { all: r })) };
  return shared.length ? { all: [...shared, branch] } : branch;
}

function describeDnf(clauses: readonly (readonly Lit[])[]): string {
  const c = clauses.map((cl) => cl.map(describeLit).join(" and "));
  return c.length === 1 ? c[0] : c.map((x) => `(${x})`).join(" or ");
}

function describeLit(l: Lit): string {
  if ("op" in l) {
    if (l.op === "truthy") return `${l.fact} is yes`;
    if (l.op === "in") return `${l.fact} is one of ${(l.value as readonly unknown[]).join("/")}`;
    if (l.op === "eq") return `${l.fact} is ${String(l.value)}`;
    const sym = { gt: ">", gte: "≥", lt: "<", lte: "≤" }[l.op];
    return `${l.fact} ${sym} ${String(l.value)}`;
  }
  return "";
}

/** Deterministic checks every proposal must pass before shadow testing. */
export function validateProposal(p: Proposal, existing: readonly KnowledgeAtom[], o: Required<LearnerOptions>): string[] {
  const errs: string[] = [];
  const a = p.atom;
  if (!/^[a-z_]+(\.[a-z0-9-]+)+@\d+$/.test(a.id)) errs.push("id format");
  if (existing.some((e) => e.id === a.id)) errs.push("id already used");
  for (const f of factsIn(a.when)) {
    if (!FACTS[f]) errs.push(`unknown fact ${f}`);
    if (f === "yearBuilt" && p.kind === "new") errs.push("learned test on a regulatory year");
  }
  if (!a.sources.length) errs.push("no source");
  for (const s of a.sources) {
    if (!SOURCES[s]) errs.push(`unregistered source ${s}`);
    else if (!a.jurisdictions.some((j) => SOURCES[s].jurisdictions.includes(j))) errs.push(`source ${s} wrong jurisdiction`);
  }
  if (a.mechanism.trim().length <= 60) errs.push("mechanism too short");
  if (/S(500|520|540|700):20\d\d/.test(JSON.stringify(a))) errs.push("hand-typed standard edition");
  if (p.evidence.support < o.minSupport) errs.push("support below minimum");
  if (p.evidence.precision < o.minPrecision) errs.push("precision below minimum");
  const minRecall = p.kind === "new" ? o.minRecallNew : o.minRecallRevision;
  if (p.evidence.recall < minRecall) errs.push("recall below minimum");
  if (p.kind === "revision") {
    const orig = existing.find((e) => e.id === p.replaces);
    if (!orig) errs.push("revision of unknown atom");
    else {
      if (orig.severity === "stop_work") errs.push("never narrows a stop-work atom");
      if (orig.tier === "government") errs.push("never narrows a government-tier atom");
      if ((p.evidence.basePrecision ?? 1) + 0.05 > p.evidence.precision) errs.push("narrowing does not clearly help");
    }
  }
  const sameCond = existing.some(
    (e) => e.action.itemType === a.action.itemType && JSON.stringify(e.when) === JSON.stringify(a.when) && e.jurisdictions.join() === a.jurisdictions.join(),
  );
  if (sameCond) errs.push("duplicates an existing atom");
  return errs;
}

const DEFAULTS: Required<LearnerOptions> = {
  minSupport: 20,
  minPrecision: 0.9,
  minRecallNew: 0.8,
  minRecallRevision: 0.85,
  maxLiterals: 3,
  maxClauses: 2,
  minClauseSupport: 10,
  round: 0,
};

const bump = (id: string) => id.replace(/@(\d+)$/, (_, n) => `@${Number(n) + 1}`);

/**
 * Propose new atoms for missing lines and narrower atoms for false lines.
 * `served` is the engine the records were judged against; `taken` lists ids
 * already used (served, candidates, rejected) so ids never collide.
 */
export function learnProposals(
  records: readonly JudgedRecord[],
  served: readonly KnowledgeAtom[],
  taken: readonly KnowledgeAtom[],
  blocked: ReadonlySet<string>,
  opts: LearnerOptions = {},
): { proposals: Proposal[]; rejected: { proposal: Proposal; reasons: string[] }[] } {
  const o = { ...DEFAULTS, ...opts };
  const lits = candidateLiterals(records);
  const truth = lits.map((l) => Uint8Array.from(records, (r) => (evaluateCondition(l, r.facts).value === true ? 1 : 0)));
  const proposals: Proposal[] = [];
  const rejected: { proposal: Proposal; reasons: string[] }[] = [];
  const allIds = [...served, ...taken];

  const consider = (p: Proposal) => {
    const reasons = validateProposal(p, [...allIds, ...proposals.map((x) => x.atom)], o);
    if (reasons.length) rejected.push({ proposal: p, reasons });
    else proposals.push(p);
  };

  // 1. Missing lines → new field_outcome atoms, one per (itemType, jurisdiction).
  const missingBy = new Map<string, MissingFinding[]>();
  records.forEach((r) => {
    for (const m of r.missing) {
      const k = `${r.jurisdiction}|${m.itemType}`;
      const xs = missingBy.get(k) ?? [];
      xs.push(m);
      missingBy.set(k, xs);
    }
  });
  for (const [k, findings] of missingBy) {
    if (findings.length < o.minSupport || blocked.has(k)) continue;
    const [j, itemType] = k.split("|") as [Jurisdiction, string];
    const pos: number[] = [];
    const neg: number[] = [];
    records.forEach((r, i) => {
      if (r.jurisdiction !== j) return;
      if (r.required.includes(itemType)) pos.push(i);
      else neg.push(i);
    });
    const ind = induceDnf(pos, neg, truth, lits, { ...o, minRecall: o.minRecallNew });
    if (!ind.clauses.length) continue;
    const f = findings[0];
    const sevVotes = new Map<Severity, number>();
    findings.forEach((x) => sevVotes.set(x.severity, (sevVotes.get(x.severity) ?? 0) + 1));
    const severity = [...sevVotes.entries()].sort((a, b) => b[1] - a[1])[0][0];
    let id = `learned.${itemType.replace(/_/g, "-")}.${j.toLowerCase()}@1`;
    while (allIds.some((a) => a.id === id) || proposals.some((p) => p.atom.id === id)) id = bump(id);
    const when: Condition = dnfToCondition(ind.clauses);
    const atom: KnowledgeAtom = {
      id,
      domain: f.domain as HazardDomain,
      title: `Learned: ${f.description}`,
      jurisdictions: [j],
      when,
      severity,
      action: { itemType, description: f.description },
      mechanism: `Learned in round ${o.round} from ${findings.length} judged ${j} jobs: reviewers required this line whenever ${describeDnf(ind.clauses)} (precision ${(ind.precision * 100).toFixed(1)}%, recall ${(ind.recall * 100).toFixed(1)}%). Needs hygienist wording before it ships.`,
      sources: [...new Set(f.sources)].filter((s) => SOURCES[s]?.jurisdictions.includes(j)),
      tier: "field_outcome",
    };
    consider({ kind: "new", atom, itemType, jurisdiction: j, evidence: { support: findings.length, precision: ind.precision, recall: ind.recall } });
  }

  // 2. False lines → narrower versions of the atoms that produce them.
  for (const a of served) {
    for (const j of a.jurisdictions) {
      if (blocked.has(`${j}|${a.id}`)) continue;
      const pos: number[] = [];
      const neg: number[] = [];
      records.forEach((r, i) => {
        if (r.jurisdiction !== j || !r.fired.includes(a.id)) return;
        if (r.unwarranted.includes(a.action.itemType)) neg.push(i);
        else if (r.required.includes(a.action.itemType)) pos.push(i);
      });
      if (neg.length < o.minSupport || neg.length / Math.max(1, pos.length + neg.length) < 0.05) continue;
      const basePrecision = pos.length / (pos.length + neg.length);
      const ind = induceDnf(pos, neg, truth, lits, { ...o, minRecall: o.minRecallRevision });
      if (!ind.clauses.length) continue;
      const narrowing = dnfToCondition(ind.clauses);
      let id = bump(a.id);
      while (allIds.some((x) => x.id === id) || proposals.some((p) => p.atom.id === id)) id = bump(id);
      const atom: KnowledgeAtom = {
        ...a,
        id,
        jurisdictions: [j],
        // A per-jurisdiction narrowing keeps only the sources that cover that jurisdiction.
        sources: a.sources.filter((src) => SOURCES[src]?.jurisdictions.includes(j)),
        when: { all: [a.when, ...("all" in narrowing ? narrowing.all : [narrowing])] },
        tier: "field_outcome",
        mechanism: `${a.mechanism} [Learned narrowing, round ${o.round}: reviewers judged this line not warranted on ${neg.length} of ${
          pos.length + neg.length
        } ${j} jobs; it now also needs ${describeDnf(ind.clauses)}. Needs hygienist sign-off.]`,
      };
      consider({
        kind: "revision",
        atom,
        replaces: a.id,
        itemType: a.action.itemType,
        jurisdiction: j,
        evidence: { support: neg.length, precision: ind.precision, recall: ind.recall, basePrecision },
      });
    }
  }
  return { proposals, rejected };
}
