/**
 * Knowledge Factory — the ratchet metric.
 *
 * Metric: FULL-CHAIN ATOMS — decisions that carry all four links:
 *   trigger (machine-checkable) + mechanism (why) + source (cited) +
 *   verification (how to prove the step worked).
 * Atoms without a verification link still count as "partial" — they are
 * useful scope but cannot be graded by a clearance test.
 */

import { ALL_ATOMS } from "./atoms";
import { HAZARD_DOMAINS, type HazardDomain, type Jurisdiction, type KnowledgeAtom } from "./types";

export interface DomainScore {
  domain: HazardDomain;
  atoms: number;
  fullChain: number;
  withMechanism: number;
  bySeverity: Record<"stop_work" | "required" | "recommended", number>;
  jurisdictions: Record<Jurisdiction, number>;
}

export function isFullChain(a: KnowledgeAtom): boolean {
  return a.mechanism.trim().length > 0 && a.sources.length > 0 && a.verification !== undefined;
}

export function scorecard(atoms: readonly KnowledgeAtom[] = ALL_ATOMS): {
  total: number;
  fullChain: number;
  domains: DomainScore[];
} {
  const domains = HAZARD_DOMAINS.map((domain): DomainScore => {
    const ds = atoms.filter((a) => a.domain === domain);
    return {
      domain,
      atoms: ds.length,
      fullChain: ds.filter(isFullChain).length,
      withMechanism: ds.filter((a) => a.mechanism.trim().length > 0).length,
      bySeverity: {
        stop_work: ds.filter((a) => a.severity === "stop_work").length,
        required: ds.filter((a) => a.severity === "required").length,
        recommended: ds.filter((a) => a.severity === "recommended").length,
      },
      jurisdictions: {
        AU: ds.filter((a) => a.jurisdictions.includes("AU")).length,
        NZ: ds.filter((a) => a.jurisdictions.includes("NZ")).length,
      },
    };
  });
  return { total: atoms.length, fullChain: atoms.filter(isFullChain).length, domains };
}
