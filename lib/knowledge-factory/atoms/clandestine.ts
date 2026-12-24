/**
 * Clandestine drug laboratory and methamphetamine-residue atoms.
 *
 * RestoreAssist had no scope engine for this domain before the Knowledge
 * Factory (a meth-screen field only). AU and NZ thresholds differ and the NZ
 * rental limit differs again, so each threshold is its own atom with its own
 * jurisdiction — never a single hard-coded number.
 */

import type { KnowledgeAtom } from "../types";

const suspected = { fact: "clandestineSuspected", op: "truthy" } as const;

export const CLANDESTINE_ATOMS: readonly KnowledgeAtom[] = [
  {
    id: "clan.hazard-assessment-first@1",
    domain: "clandestine",
    title: "Stop work until a qualified hazard assessment is done",
    jurisdictions: ["AU", "NZ"],
    when: suspected,
    severity: "stop_work",
    action: {
      itemType: "clan_hazard_assessment",
      description:
        "Independent contamination assessment by a qualified consultant before any cleaning, removal or occupancy",
    },
    mechanism:
      "A former lab can hold solvents, corrosives and drug residues the crew cannot see or smell. Methamphetamine is measured because it is a reliable marker, not because it is the only hazard. Cleaning before the site is characterised spreads residue and destroys the evidence the validation report depends on.",
    verification: {
      method: "Consultant's assessment report",
      criterion: "Report on file before any cleaning, with a sampling plan for validation",
    },
    sources: ["au.clandestine-guidelines-2011", "au.enhealth-clandestine", "nz.nzs8510-2017"],
    tier: "government",
    agents: ["methamphetamine", "solvents", "corrosives"],
  },
  {
    id: "clan.manufacture-full-chemical-scope@1",
    domain: "clandestine",
    title: "Manufacture sites need a full chemical scope, not just meth wipes",
    jurisdictions: ["AU", "NZ"],
    // Unknown activity is treated as manufacture until shown otherwise.
    when: { all: [suspected, { fact: "clandestineActivity", op: "in", value: ["manufacture", "unknown"] }] },
    severity: "required",
    action: {
      itemType: "clan_chemical_contamination_survey",
      description:
        "Survey of plumbing, drains, septic, ceiling space, soil and ventilation for process chemicals and waste",
    },
    mechanism:
      "Manufacture uses and dumps precursor and solvent chemicals; waste often goes down sinks, toilets and into soil. Residue levels at labs can be orders of magnitude above use-only homes, so the sampling plan and the removal scope are both larger.",
    verification: {
      method: "Consultant's survey of drains, septic, ceiling, soil and ventilation",
      criterion: "Each listed pathway sampled or ruled out in writing",
    },
    sources: ["au.clandestine-guidelines-2011", "au.wa-health-illicit-drug", "nz.tenancy-meth"],
    tier: "government",
    agents: ["methamphetamine", "solvents", "acids", "phosphorus compounds"],
  },
  {
    id: "clan.porous-removal@1",
    domain: "clandestine",
    title: "Remove porous materials that hold residue",
    jurisdictions: ["AU", "NZ"],
    when: { all: [suspected, { fact: "porousMaterialsAffected", op: "truthy" }] },
    severity: "required",
    action: {
      itemType: "clan_porous_removal",
      description: "Remove and bag carpets, underlay, soft furnishings and absorbent linings in contaminated areas",
      unit: "m²",
      quantityFact: "affectedAreaM2",
    },
    mechanism:
      "Residue absorbs into fibres and porous linings and cannot be washed out to a verifiable level; removal is faster and cheaper than repeated failed validation rounds.",
    verification: {
      method: "Photo record and waste disposal docket",
      criterion: "Porous materials removed from every area above the validation level",
    },
    sources: ["au.clandestine-guidelines-2011", "nz.nzs8510-2017"],
    tier: "government",
  },
  {
    id: "clan.presumptive-is-screen-only@1",
    domain: "clandestine",
    title: "A field kit result is a screen, not a validation",
    jurisdictions: ["AU", "NZ"],
    when: { all: [suspected, { fact: "methScreenMethod", op: "eq", value: "presumptive_kit" }] },
    severity: "required",
    action: {
      itemType: "clan_lab_quantitative_sampling",
      description: "Quantitative surface wipe sampling analysed by an accredited laboratory",
    },
    mechanism:
      "Presumptive kits can react below the guideline level and cannot give a concentration, so they decide where to sample, not whether a property is clean.",
    verification: {
      method: "Accredited laboratory certificate of analysis",
      criterion: "Quantitative results reported for each sampled area",
    },
    sources: ["lit.meth-field-tests"],
    tier: "peer_reviewed",
  },
  {
    id: "clan.au.meth-residential-hil@1",
    domain: "clandestine",
    title: "AU residential validation level — 0.5 µg/100 cm²",
    jurisdictions: ["AU"],
    when: {
      all: [suspected, { fact: "propertyUse", op: "in", value: ["residential", "rental_residential"] }],
    },
    severity: "required",
    action: {
      itemType: "clan_validation_sampling",
      description: "Post-decontamination validation sampling against the Australian residential investigation level",
    },
    mechanism:
      "The national guidelines set a health investigation level for methamphetamine on residential surfaces; validation sampling after cleaning proves each area is at or below it before re-occupancy.",
    verification: {
      method: "Laboratory-analysed surface wipe samples, each area",
      criterion: "Every sample at or below the residential investigation level",
      threshold: 0.5,
      unit: "µg/100 cm²",
      direction: "at_or_below",
    },
    sources: ["au.clandestine-guidelines-2011", "lit.meth-au-levels"],
    tier: "government",
    agents: ["methamphetamine"],
  },
  {
    id: "clan.au.meth-commercial-il@1",
    domain: "clandestine",
    title: "AU commercial validation level — 10 µg/100 cm²",
    jurisdictions: ["AU"],
    when: { all: [suspected, { fact: "propertyUse", op: "eq", value: "commercial" }] },
    severity: "required",
    action: {
      itemType: "clan_validation_sampling",
      description: "Post-decontamination validation sampling against the Australian commercial investigation level",
    },
    mechanism:
      "Commercial premises use a higher investigation level because exposure time and occupant profile differ from homes.",
    verification: {
      method: "Laboratory-analysed surface wipe samples, each area",
      criterion: "Every sample at or below the commercial investigation level",
      threshold: 10,
      unit: "µg/100 cm²",
      direction: "at_or_below",
    },
    sources: ["au.clandestine-guidelines-2011", "lit.meth-au-levels"],
    tier: "government",
    agents: ["methamphetamine"],
  },
  {
    id: "clan.nz.rental-max-acceptable@1",
    domain: "clandestine",
    title: "NZ rental use-only — 15 µg/100 cm² maximum acceptable level",
    jurisdictions: ["NZ"],
    when: {
      all: [
        suspected,
        { fact: "propertyUse", op: "eq", value: "rental_residential" },
        { fact: "clandestineActivity", op: "eq", value: "use_only" },
      ],
    },
    severity: "required",
    action: {
      itemType: "clan_validation_sampling",
      description: "Decontaminate and validate rental premises against the NZ regulated maximum acceptable level",
    },
    mechanism:
      "NZ rental regulations read the NZS 8510 limits as a 15 µg/100 cm² maximum acceptable level for residue from use; the scope must not over-sell decontamination below what the regulation requires.",
    verification: {
      method: "Detailed testing per the regulations",
      criterion: "Residue no longer above the maximum acceptable level",
      threshold: 15,
      unit: "µg/100 cm²",
      direction: "at_or_below",
    },
    sources: ["nz.hud-meth-regulations", "nz.tenancy-meth"],
    tier: "government",
    agents: ["methamphetamine"],
  },
  {
    id: "clan.nz.nzs8510-high-use@1",
    domain: "clandestine",
    title: "NZ manufacture or non-rental — NZS 8510 1.5 µg/100 cm² high-use areas",
    jurisdictions: ["NZ"],
    when: {
      all: [
        suspected,
        {
          any: [
            // Unknown activity is treated as manufacture until shown otherwise.
            { fact: "clandestineActivity", op: "in", value: ["manufacture", "unknown"] },
            { fact: "propertyUse", op: "in", value: ["residential", "commercial"] },
          ],
        },
      ],
    },
    severity: "required",
    action: {
      itemType: "clan_validation_sampling",
      description: "Decontaminate high-use areas to NZS 8510 and validate by testing",
    },
    mechanism:
      "Where meth was made, residue is a marker for other toxic process chemicals, so the stricter NZS 8510 level applies (3.8 µg/100 cm² for limited-use areas).",
    verification: {
      method: "Testing per NZS 8510:2017",
      criterion: "High-use areas at or below the NZS 8510 limit",
      threshold: 1.5,
      unit: "µg/100 cm²",
      direction: "at_or_below",
    },
    sources: ["nz.nzs8510-2017", "nz.tenancy-meth"],
    tier: "standard",
    agents: ["methamphetamine"],
  },
];
