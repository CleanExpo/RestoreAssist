/**
 * Knowledge Factory — core types.
 *
 * A Knowledge Atom is the unit of RestoreAssist's own restoration IP: one
 * decision, written down completely so that a machine can apply it, a
 * hygienist can audit it, and job outcomes can grade it.
 *
 *   WHEN   site facts match          (trigger)
 *   DO     this scope line           (action)
 *   BECAUSE this is the mechanism    (hygienist-level "why", our own words)
 *   PROVE  it with this criterion    (verification / clearance)
 *   PER    these sources             (provenance, tiered)
 *   SCORED by field outcomes         (calibration — the learning loop)
 *
 * Standards text is never stored here (see lib/standards/copyright-guard.ts):
 * atoms cite a standard and state the principle in RestoreAssist's own words.
 * Government guidance (public, AU/NZ) is cited with its URL.
 */

export type Jurisdiction = "AU" | "NZ";

export type HazardDomain =
  | "water"
  | "sewage"
  | "biohazard"
  | "mould"
  | "fire_smoke"
  | "clandestine"
  | "cross_hazard";

export const HAZARD_DOMAINS: readonly HazardDomain[] = [
  "water",
  "sewage",
  "biohazard",
  "mould",
  "fire_smoke",
  "clandestine",
  "cross_hazard",
] as const;

/**
 * How strong the evidence behind an atom is. Ordered strongest first.
 * `field_outcome` atoms are born from RestoreAssist's own job data — they
 * are the part of the IP no competitor can copy.
 */
export type EvidenceTier =
  | "government" // published AU/NZ government or regulator guidance
  | "standard" // a published standard (IICRC / AS / NZS) — cited, never quoted
  | "peer_reviewed" // journal literature
  | "industry_practice" // established trade practice, no single citable source
  | "field_outcome"; // learned from RestoreAssist's own completed jobs

export type Severity =
  /** Work must not proceed until this is resolved. */
  | "stop_work"
  /** Must be in scope. */
  | "required"
  /** Should be offered; technician may decline with a reason. */
  | "recommended";

export type FactValue = string | number | boolean;

/** Site facts for one job. Missing keys mean "not yet known". */
export type JobFacts = Record<string, FactValue | undefined>;

export type Condition =
  | { fact: string; op: "eq"; value: FactValue }
  | { fact: string; op: "in"; value: readonly FactValue[] }
  | { fact: string; op: "gte" | "lte" | "gt" | "lt"; value: number }
  | { fact: string; op: "truthy" }
  | { all: readonly Condition[] }
  | { any: readonly Condition[] };

export interface AtomAction {
  /** Stable machine key; maps to a price-list line downstream. */
  itemType: string;
  /** Plain-English scope line a customer or adjuster can read. */
  description: string;
  unit?: string;
  /** Fact whose value is the quantity (e.g. "affectedAreaM2"). */
  quantityFact?: string;
}

export interface Verification {
  /** How the result is checked. */
  method: string;
  /** What "pass" means, in words. */
  criterion: string;
  /** Numeric pass threshold, where one exists. */
  threshold?: number;
  unit?: string;
  /** Pass when the measured value is at or below (default) / at or above. */
  direction?: "at_or_below" | "at_or_above";
}

export interface KnowledgeAtom {
  /** Stable, versioned id, e.g. "clan.au.meth-residential-hil@1". */
  id: string;
  domain: HazardDomain;
  title: string;
  /** Jurisdictions this atom is valid for. */
  jurisdictions: readonly Jurisdiction[];
  when: Condition;
  severity: Severity;
  action: AtomAction;
  /** Hygienist-level explanation of WHY, in RestoreAssist's own words. */
  mechanism: string;
  verification?: Verification;
  /** Ids into SOURCES. */
  sources: readonly string[];
  tier: EvidenceTier;
  /** Agents involved (chemicals, organisms) — feeds the hazard graph. */
  agents?: readonly string[];
}

export interface Source {
  id: string;
  title: string;
  publisher: string;
  year?: number;
  url?: string;
  /**
   * For IICRC standards: the standard key. The citation is resolved per job
   * jurisdiction by applicableStandard(): S500 is AS-IICRC S500:2025 everywhere,
   * the others the AS-IICRC adoption in AU and the ANSI original in NZ. Never hand-typed.
   */
  standard?: "S500" | "S520" | "S540" | "S700";
  tier: EvidenceTier;
  jurisdictions: readonly Jurisdiction[];
}

/** One fact the engine can ask for — this is Margot's question bank. */
export interface FactSpec {
  key: string;
  type: "boolean" | "number" | "enum";
  question: string;
  options?: readonly string[];
  unit?: string;
}
