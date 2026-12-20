/**
 * Learning harness — the expert answer key.
 *
 * Every synthetic job carries a hidden "expert answer": the scope lines,
 * stop-work items and clearance thresholds an expert would require, given the
 * job's TRUE facts. It is the yardstick for the held-out learning curve, and
 * the engine never sees it.
 *
 * How it is built (and its limit, stated plainly):
 *   1. Every atom in the shipped engine becomes an expert rule unchanged — the
 *      expert agrees with the engine except where listed below.
 *   2. EXPERT_CORRECTIONS narrow an atom where its own source says it is too
 *      broad (today: the founder's mould-by-condition ruling, 20/12/2026).
 *   3. EXPERT_ADDITIONS are lines the cited sources require that no shipped
 *      atom produces yet.
 *
 * So the learning curve measures whether the loop can find THESE known gaps
 * blind, from judge verdicts alone. It cannot show gaps nobody has written
 * down; that is what a real judge (Jev) on real jobs is for. Every correction
 * and addition is reviewable here and cites a registered source.
 */

import { ALL_ATOMS } from "../atoms";
import { evaluateCondition } from "../engine";
import type { Condition, HazardDomain, JobFacts, Jurisdiction, Severity } from "../types";

export interface ExpertRule {
  key: string;
  itemType: string;
  description: string;
  domain: HazardDomain;
  severity: Severity;
  jurisdictions: readonly Jurisdiction[];
  when: Condition;
  sources: readonly string[];
  threshold?: number;
  unit?: string;
  /** "atom:<id>", "correction:<id>" or "addition:<key>". */
  origin: string;
}

export interface ExpertLine {
  itemType: string;
  description: string;
  domain: HazardDomain;
  severity: Severity;
  sources: string[];
  /** Pass thresholds the expert requires for this line (empty when none). */
  thresholds: number[];
  unit?: string;
  /** Facts the rules that require this line depend on. */
  dependsOn: string[];
}

export type ExpertAnswer = Map<string, ExpertLine>;

const mouldVisible = { fact: "visibleMouldGrowth", op: "truthy" } as const;
const cat = (c: string) => ({ fact: "waterCategory", op: "eq", value: c }) as const;

/** Narrowed conditions, keyed by the atom id they replace in the answer key. */
export const EXPERT_CORRECTIONS: Record<string, { when: Condition; reason: string }> = {
  "mould.physical-removal@1": {
    when: { all: [mouldVisible, { fact: "mouldCondition", op: "eq", value: "3" }] },
    reason:
      "Founder ruling 20/12/2026 (lib/scope-mould.ts): only Condition 3 (actual growth) is removed; Condition 2 settled spores are cleaned, nothing removed.",
  },
  "mould.containment-negative-air@1": {
    when: {
      all: [
        { fact: "mouldCondition", op: "eq", value: "3" },
        { any: [{ fact: "affectedAreaM2", op: "gt", value: 1 }, { fact: "hvacAffected", op: "truthy" }] },
      ],
    },
    reason: "Founder ruling 20/12/2026: extent sizes containment only for Condition 3 growth.",
  },
};

export const EXPERT_ADDITIONS: readonly ExpertRule[] = [
  {
    key: "nz-sewage-disinfection",
    itemType: "sewage_disinfection",
    description: "Clean, then disinfect Category 3-affected surfaces with a product suited to the claim relied on",
    domain: "sewage",
    severity: "required",
    jurisdictions: ["NZ"],
    when: cat("3"),
    sources: ["iicrc.s500"],
    origin: "addition:nz-sewage-disinfection",
  },
  {
    key: "nz-bio-disinfection",
    itemType: "bio_disinfection",
    description: "Clean, then disinfect surfaces that held blood or body fluids",
    domain: "biohazard",
    severity: "required",
    jurisdictions: ["NZ"],
    when: { fact: "bloodOrBodyFluids", op: "truthy" },
    sources: ["iicrc.s540"],
    origin: "addition:nz-bio-disinfection",
  },
  {
    key: "cat2-porous-removal",
    itemType: "water_cat2_porous_removal",
    description: "Remove wet underlay and assess Category 2-affected porous materials for removal or cleaning",
    domain: "water",
    severity: "required",
    jurisdictions: ["AU", "NZ"],
    when: { all: [cat("2"), { fact: "porousMaterialsAffected", op: "truthy" }] },
    sources: ["iicrc.s500"],
    origin: "addition:cat2-porous-removal",
  },
  {
    key: "cat2-deteriorates",
    itemType: "water_category_reassessment",
    description: "Re-assess water category; grey water left standing is treated as Category 3 unless evidence shows otherwise",
    domain: "water",
    severity: "required",
    jurisdictions: ["AU", "NZ"],
    when: { all: [cat("2"), { fact: "hoursSinceLoss", op: "gt", value: 48 }] },
    sources: ["iicrc.s500"],
    origin: "addition:cat2-deteriorates",
  },
  {
    key: "mould-condition-2-clean",
    itemType: "mould_hepa_damp_wipe",
    description: "HEPA vacuum and damp-wipe surfaces carrying settled spores (Condition 2 — nothing removed)",
    domain: "mould",
    severity: "required",
    jurisdictions: ["AU", "NZ"],
    when: { fact: "mouldCondition", op: "eq", value: "2" },
    sources: ["iicrc.s520"],
    origin: "addition:mould-condition-2-clean",
  },
];

const baseId = (id: string) => id.replace(/@\d+$/, "");
function correctionFor(id: string): { when: Condition; reason: string } | undefined {
  const k = Object.keys(EXPERT_CORRECTIONS).find((c) => baseId(c) === baseId(id));
  return k ? EXPERT_CORRECTIONS[k] : undefined;
}

export function buildExpertRules(): ExpertRule[] {
  const fromAtoms = ALL_ATOMS.map((a): ExpertRule => {
    // Matched on the unversioned id, so the key does not move when an atom is
    // re-versioned: once the shipped atom already says what the correction
    // says, applying it again changes nothing.
    const corr = EXPERT_CORRECTIONS[a.id] ?? correctionFor(a.id);
    return {
      key: a.id,
      itemType: a.action.itemType,
      description: a.action.description,
      domain: a.domain,
      severity: a.severity,
      jurisdictions: a.jurisdictions,
      when: corr ? corr.when : a.when,
      sources: a.sources,
      threshold: a.verification?.threshold,
      unit: a.verification?.unit,
      origin: corr ? `correction:${a.id}` : `atom:${a.id}`,
    };
  });
  return [...fromAtoms, ...EXPERT_ADDITIONS];
}

export const EXPERT_RULES: readonly ExpertRule[] = buildExpertRules();

export function factsIn(c: Condition): string[] {
  if ("all" in c) return c.all.flatMap(factsIn);
  if ("any" in c) return c.any.flatMap(factsIn);
  return [c.fact];
}

const RANK: Record<Severity, number> = { stop_work: 0, required: 1, recommended: 2 };

/**
 * The lines an expert requires for these facts. With true facts this is the
 * hidden answer key; with a job's observed facts it is what an expert looking
 * at the same screen as the engine would say (rules that cannot be decided
 * are left out).
 */
export function expertAnswer(
  facts: JobFacts,
  j: Jurisdiction,
  rules: readonly ExpertRule[] = EXPERT_RULES,
): ExpertAnswer {
  const out: ExpertAnswer = new Map();
  for (const r of rules) {
    if (!r.jurisdictions.includes(j)) continue;
    if (evaluateCondition(r.when, facts).value !== true) continue;
    const line = out.get(r.itemType) ?? {
      itemType: r.itemType,
      description: r.description,
      domain: r.domain,
      severity: r.severity,
      sources: [],
      thresholds: [],
      unit: r.unit,
      dependsOn: [],
    };
    if (RANK[r.severity] < RANK[line.severity]) line.severity = r.severity;
    for (const s of r.sources) if (!line.sources.includes(s)) line.sources.push(s);
    if (r.threshold !== undefined && !line.thresholds.includes(r.threshold)) line.thresholds.push(r.threshold);
    for (const f of factsIn(r.when)) if (!line.dependsOn.includes(f)) line.dependsOn.push(f);
    out.set(r.itemType, line);
  }
  for (const l of out.values()) l.thresholds.sort((a, b) => a - b);
  return out;
}

/** Facts each itemType's rules depend on, across all rules (for missing-fact credit). */
export function dependenciesByItem(rules: readonly ExpertRule[] = EXPERT_RULES): Map<string, Set<string>> {
  const m = new Map<string, Set<string>>();
  for (const r of rules) {
    const s = m.get(r.itemType) ?? new Set<string>();
    factsIn(r.when).forEach((f) => s.add(f));
    m.set(r.itemType, s);
  }
  return m;
}

/** Every line the expert can ask for — the judge's catalogue. */
export interface CatalogueLine {
  itemType: string;
  description: string;
  domain: HazardDomain;
  severity: Severity;
  sources: readonly string[];
  jurisdictions: Jurisdiction[];
}

export function lineCatalogue(rules: readonly ExpertRule[] = EXPERT_RULES): CatalogueLine[] {
  const m = new Map<string, CatalogueLine>();
  for (const r of rules) {
    const c = m.get(r.itemType);
    if (!c) {
      m.set(r.itemType, {
        itemType: r.itemType,
        description: r.description,
        domain: r.domain,
        severity: r.severity,
        sources: r.sources,
        jurisdictions: [...r.jurisdictions],
      });
    } else {
      for (const j of r.jurisdictions) if (!c.jurisdictions.includes(j)) c.jurisdictions.push(j);
    }
  }
  return [...m.values()].sort((a, b) => a.itemType.localeCompare(b.itemType));
}
