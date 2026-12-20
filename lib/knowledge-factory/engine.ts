/**
 * Knowledge Factory — inference engine.
 *
 * Applies Knowledge Atoms to one job's facts with three-valued logic:
 *   true    → the atom fires: a scope line, its reason and its clearance test
 *   false   → the atom does not apply
 *   unknown → a fact is missing: the engine asks for it, ranked by how much
 *             scope the answer would unlock (stop-work questions first)
 *
 * Pure and deterministic: no I/O, no AI call. The same facts always give the
 * same scope, which is what makes the output auditable and the IP testable.
 */

import { ALL_ATOMS } from "./atoms";
import { FACTS } from "./facts";
import { getSource } from "./sources";
import type {
  Condition,
  FactValue,
  JobFacts,
  Jurisdiction,
  KnowledgeAtom,
  Severity,
  Verification,
} from "./types";

type Tri = { value: boolean | null; missing: string[] };


const isKnown = (v: FactValue | undefined): v is FactValue => v !== undefined && v !== "";

export function evaluateCondition(cond: Condition, facts: JobFacts): Tri {
  if ("all" in cond) {
    const parts = cond.all.map((c) => evaluateCondition(c, facts));
    if (parts.some((p) => p.value === false)) return { value: false, missing: [] };
    const missing = parts.flatMap((p) => p.missing);
    return missing.length ? { value: null, missing } : { value: true, missing: [] };
  }
  if ("any" in cond) {
    const parts = cond.any.map((c) => evaluateCondition(c, facts));
    if (parts.some((p) => p.value === true)) return { value: true, missing: [] };
    const missing = parts.flatMap((p) => p.missing);
    return missing.length ? { value: null, missing } : { value: false, missing: [] };
  }
  const v = facts[cond.fact];
  if (!isKnown(v)) return { value: null, missing: [cond.fact] };
  switch (cond.op) {
    case "truthy":
      return { value: v === true || v === "true" || v === "yes", missing: [] };
    case "eq":
      return { value: String(v) === String(cond.value), missing: [] };
    case "in":
      return { value: cond.value.map(String).includes(String(v)), missing: [] };
    case "gt":
    case "gte":
    case "lt":
    case "lte": {
      const n = typeof v === "number" ? v : Number(v);
      if (!Number.isFinite(n)) return { value: null, missing: [cond.fact] };
      const ok =
        cond.op === "gt" ? n > cond.value : cond.op === "gte" ? n >= cond.value : cond.op === "lt" ? n < cond.value : n <= cond.value;
      return { value: ok, missing: [] };
    }
  }
}

export interface ScopeLine {
  itemType: string;
  description: string;
  severity: Severity;
  quantity?: number;
  unit?: string;
  /** Hygienist-level reason, one per contributing atom. */
  why: string[];
  /** Human-readable citations. */
  citations: string[];
  atomIds: string[];
}

export interface ClearanceTest extends Verification {
  itemType: string;
  atomId: string;
}

export interface Question {
  fact: string;
  question: string;
  options?: readonly string[];
  unit?: string;
  /** Atoms this answer would settle. */
  unlocks: number;
  /** Highest severity among those atoms. */
  severity: Severity;
  /**
   * follow_up — completes a rule in a hazard domain already active on this
   *             job, or a cross-hazard rule (ask now, in context);
   * screening — a hazard not yet suggested by anything on site (ask once, at
   *             the end, as a short checklist).
   */
  kind: "follow_up" | "screening";
}

export interface FactoryResult {
  jurisdiction: Jurisdiction;
  stopWork: ScopeLine[];
  lines: ScopeLine[];
  clearance: ClearanceTest[];
  questions: Question[];
  agents: string[];
  firedAtomIds: string[];
}

const SEVERITY_RANK: Record<Severity, number> = { stop_work: 0, required: 1, recommended: 2 };

function cite(sourceId: string): string {
  const s = getSource(sourceId);
  return s.citation ?? `${s.publisher}${s.year ? ` (${s.year})` : ""} — ${s.title}`;
}

function stricter(a: ClearanceTest, b: ClearanceTest): ClearanceTest {
  if (a.threshold === undefined || b.threshold === undefined) return a;
  const below = (a.direction ?? "at_or_below") === "at_or_below";
  return below ? (b.threshold < a.threshold ? b : a) : b.threshold > a.threshold ? b : a;
}

export function runKnowledgeFactory(
  facts: JobFacts,
  jurisdiction: Jurisdiction,
  atoms: readonly KnowledgeAtom[] = ALL_ATOMS,
): FactoryResult {
  const byItem = new Map<string, ScopeLine>();
  const clearanceByItem = new Map<string, ClearanceTest>();
  const pending = new Map<string, { unlocks: number; severity: Severity; followUp: boolean }>();
  const unresolved: { atom: KnowledgeAtom; missing: string[] }[] = [];
  const agents = new Set<string>();
  const fired: string[] = [];

  for (const atom of atoms) {
    if (!atom.jurisdictions.includes(jurisdiction)) continue;
    const r = evaluateCondition(atom.when, facts);

    if (r.value === null) {
      unresolved.push({ atom, missing: r.missing });
      continue;
    }
    if (!r.value) continue;

    fired.push(atom.id);
    atom.agents?.forEach((a) => agents.add(a));

    const qRaw = atom.action.quantityFact ? facts[atom.action.quantityFact] : undefined;
    const quantity = typeof qRaw === "number" ? qRaw : undefined;
    const existing = byItem.get(atom.action.itemType);
    if (existing) {
      existing.why.push(atom.mechanism);
      existing.atomIds.push(atom.id);
      for (const s of atom.sources) {
        const c = cite(s);
        if (!existing.citations.includes(c)) existing.citations.push(c);
      }
      if (SEVERITY_RANK[atom.severity] < SEVERITY_RANK[existing.severity]) existing.severity = atom.severity;
    } else {
      byItem.set(atom.action.itemType, {
        itemType: atom.action.itemType,
        description: atom.action.description,
        severity: atom.severity,
        quantity,
        unit: atom.action.unit,
        why: [atom.mechanism],
        citations: [...new Set(atom.sources.map(cite))],
        atomIds: [atom.id],
      });
    }

    if (atom.verification) {
      const test: ClearanceTest = { ...atom.verification, itemType: atom.action.itemType, atomId: atom.id };
      const prev = clearanceByItem.get(atom.action.itemType);
      clearanceByItem.set(atom.action.itemType, prev ? stricter(prev, test) : test);
    }
  }

  // A hazard domain is active once any of its rules has fired on this job;
  // cross-hazard rules (asbestos, electrics, structure) apply to every job.
  const activeDomains = new Set(
    atoms.filter((a) => fired.includes(a.id)).map((a) => a.domain),
  );
  activeDomains.add("cross_hazard");
  for (const { atom, missing } of unresolved) {
    const engaged = activeDomains.has(atom.domain);
    for (const f of new Set(missing)) {
      const p = pending.get(f) ?? { unlocks: 0, severity: "recommended" as Severity, followUp: false };
      p.unlocks += 1;
      p.followUp = p.followUp || engaged;
      if (SEVERITY_RANK[atom.severity] < SEVERITY_RANK[p.severity]) p.severity = atom.severity;
      pending.set(f, p);
    }
  }

  const all = [...byItem.values()].sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]);
  const questions: Question[] = [...pending.entries()]
    .filter(([fact]) => FACTS[fact])
    .map(([fact, p]) => ({
      fact,
      question: FACTS[fact].question,
      options: FACTS[fact].options,
      unit: FACTS[fact].unit,
      unlocks: p.unlocks,
      severity: p.severity,
      kind: p.followUp ? ("follow_up" as const) : ("screening" as const),
    }))
    .sort(
      (a, b) =>
        Number(a.kind === "screening") - Number(b.kind === "screening") ||
        SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
        b.unlocks - a.unlocks,
    );

  return {
    jurisdiction,
    stopWork: all.filter((l) => l.severity === "stop_work"),
    lines: all.filter((l) => l.severity !== "stop_work"),
    clearance: [...clearanceByItem.values()],
    questions,
    agents: [...agents].sort(),
    firedAtomIds: fired,
  };
}
