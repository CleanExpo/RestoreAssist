/**
 * Mould, trauma/biohazard, fire-and-smoke and cross-hazard atoms.
 */

import { regulation } from "@/lib/compliance/regulatory-registry";
import type { Jurisdiction, KnowledgeAtom } from "../types";

/**
 * Presumption build-years come from the regulatory registry, never from a
 * literal here: the registry carries the instrument, source and verified date
 * (scripts/check-regulatory-registry.ts enforces it).
 */
const PRESUMPTION_IDS = {
  asbestos: { AU: "asbestos.presumption-year.au", NZ: "asbestos.presumption-year.nz" },
  lead: { AU: "lead.presumption-year.au", NZ: "lead.presumption-year.nz" },
} as const;

function presumptionYear(domain: "asbestos" | "lead", j: Jurisdiction): number {
  const v = Number(regulation(PRESUMPTION_IDS[domain][j]).value);
  if (!Number.isFinite(v)) throw new Error(`No presumption year for ${domain} in ${j}`);
  return v;
}

const mould = { fact: "visibleMouldGrowth", op: "truthy" } as const;
/** Mould condition per the founder ruling 20/12/2026 (lib/scope-mould.ts): 1 normal, 2 settled spores, 3 actual growth. */
const mouldCondition = (c: "1" | "2" | "3") => ({ fact: "mouldCondition", op: "eq", value: c }) as const;
const fireSmoke = { fact: "fireResidueType", op: "in", value: ["protein", "synthetic", "natural", "mixed"] } as const;

export const MOULD_ATOMS: readonly KnowledgeAtom[] = [
  {
    id: "mould.fix-source-first@1",
    domain: "mould",
    title: "No remediation until the moisture source is fixed",
    jurisdictions: ["AU", "NZ"],
    when: {
      all: [
        { any: [mould, { fact: "mustyOdourNoVisibleGrowth", op: "truthy" }] },
        { fact: "moistureSourceResolved", op: "eq", value: false },
      ],
    },
    severity: "stop_work",
    action: {
      itemType: "mould_moisture_source_repair",
      description: "Find and repair the moisture source before remediation starts",
    },
    mechanism:
      "Mould is a symptom of excess moisture. Removing growth while the source remains just resets the clock — regrowth is the most common reason mould jobs fail and get disputed.",
    verification: {
      method: "Moisture readings at the source area after repair",
      criterion: "Source area reads dry and stays dry before remediation begins",
    },
    sources: ["iicrc.s520"],
    tier: "standard",
  },
  {
    id: "mould.condition2-hepa-damp-wipe@1",
    domain: "mould",
    title: "Condition 2: settled spores are cleaned off, nothing is removed",
    jurisdictions: ["AU", "NZ"],
    when: mouldCondition("2"),
    severity: "required",
    action: {
      itemType: "mould_hepa_damp_wipe",
      description: "HEPA vacuum and damp-wipe surfaces carrying settled spores and fragments (Condition 2 — nothing removed)",
      unit: "m²",
      quantityFact: "affectedAreaM2",
    },
    mechanism:
      "Condition 2 is contamination that has settled or drifted onto surfaces from growth somewhere else; nothing is growing on the material itself, so the material is sound. Spores and fragments sit on top as dust, and a HEPA vacuum followed by a damp wipe lifts them without throwing them back into the air the way dry brushing or a household vacuum does. Removing sound linings would add cost and dust without lowering exposure.",
    verification: {
      method: "Visual and white-glove or tape-lift check of cleaned surfaces against an unaffected reference area",
      criterion: "No visible dust or debris on cleaned surfaces, and settled spore levels comparable to the unaffected reference area",
    },
    sources: ["iicrc.s520", "nz.worksafe-mould", "au.wa-health-mould-2024"],
    tier: "standard",
    agents: ["fungal spores", "fungal fragments"],
  },
  {
    id: "mould.physical-removal@2",
    domain: "mould",
    title: "Condition 3: remove actual growth physically — biocide alone is not remediation",
    jurisdictions: ["AU", "NZ"],
    when: { all: [mould, mouldCondition("3")] },
    severity: "required",
    action: {
      itemType: "mould_physical_removal",
      description: "Physically remove mould growth and contaminated porous materials; clean remaining surfaces",
      unit: "m²",
      quantityFact: "affectedAreaM2",
    },
    mechanism:
      "Condition 3 means fungi are actually growing on or in the material, with hyphae rooted below the surface of porous linings. Dead mould and spores are still allergenic and can carry mycotoxins, so killing growth in place does not make a room safe; the goal is to return it to normal background fungal ecology by removal. Growth that cannot be cleaned out of a porous material is cut out and bagged. Surfaces carrying only settled spores (Condition 2) are cleaned instead, never removed.",
    verification: {
      method: "Visual and HEPA-vacuum wipe check of all treated surfaces",
      criterion: "No visible growth, staining or settled dust on treated surfaces",
    },
    sources: ["iicrc.s520", "au.wa-health-mould-2024", "nz.esr-mould-decontamination-2019"],
    tier: "standard",
    agents: ["fungal spores", "mycotoxins", "MVOCs"],
  },
  {
    id: "mould.containment-negative-air@2",
    domain: "mould",
    title: "Condition 3 over 1 m², or with the HVAC involved: contain and run negative air",
    jurisdictions: ["AU", "NZ"],
    when: {
      all: [mouldCondition("3"), { any: [{ fact: "affectedAreaM2", op: "gt", value: 1 }, { fact: "hvacAffected", op: "truthy" }] }],
    },
    severity: "required",
    action: {
      itemType: "mould_containment_negative_air",
      description: "Polythene containment under negative pressure with HEPA air filtration exhausted outside the containment",
      unit: "day",
    },
    mechanism:
      "Cutting out actual growth (Condition 3) releases far more spores and fragments than cleaning settled dust does. Past about 1 m² the release is enough to spread through the house, and if the air-conditioning system is involved it will carry spores to every room it serves whatever the area — so either branch alone calls for containment. Negative pressure makes air flow into the work zone, never out, and HEPA filtration removes particles down to spore size. Condition 2 cleaning does not need it. The trigger does not depend on growth being visible: hidden growth found in a cavity is disturbed the same way.",
    verification: {
      method: "Manometer reading across the containment boundary, logged each day",
      criterion: "Containment stays at negative pressure relative to adjoining rooms for the whole job",
    },
    sources: ["iicrc.s520", "au.wa-health-mould-2024", "au.worksafe-qld-mould", "nz.esr-mould-decontamination-2019"],
    tier: "standard",
  },
  {
    id: "mould.hidden-investigation@1",
    domain: "mould",
    title: "Musty odour without visible growth means look inside",
    jurisdictions: ["AU", "NZ"],
    when: { fact: "mustyOdourNoVisibleGrowth", op: "truthy" },
    severity: "required",
    action: {
      itemType: "mould_hidden_investigation",
      description: "Moisture mapping and small investigative openings in likely cavities",
    },
    mechanism:
      "Musty odour comes from microbial volatile compounds produced by active growth; if it is not on the surface it is usually in a wall cavity, subfloor or behind cabinetry where moisture collects.",
    verification: {
      method: "Moisture map and photos of each investigative opening",
      criterion: "Every likely cavity checked; source of the odour located or ruled out in writing",
    },
    sources: ["iicrc.s520"],
    tier: "standard",
    agents: ["MVOCs"],
  },
  {
    id: "mould.independent-clearance@1",
    domain: "mould",
    title: "Independent post-remediation verification",
    jurisdictions: ["AU", "NZ"],
    when: { all: [mould, { any: [{ fact: "vulnerableOccupants", op: "truthy" }, { fact: "affectedAreaM2", op: "gt", value: 10 }] }] },
    severity: "required",
    action: {
      itemType: "mould_independent_clearance",
      description: "Post-remediation verification by an independent indoor environmental professional",
    },
    mechanism:
      "The remediator should not mark their own homework on a large job or where occupants are at higher risk; independent verification protects the occupant and the contractor in any dispute.",
    verification: {
      method: "Visual inspection, odour check, moisture readings and sampling as the assessor determines",
      criterion: "No visible growth or debris, materials dry, and the assessor confirms return to normal fungal ecology",
    },
    sources: ["iicrc.s520"],
    tier: "standard",
  },
];

export const BIOHAZARD_ATOMS: readonly KnowledgeAtom[] = [
  {
    id: "bio.treat-as-infectious@1",
    domain: "biohazard",
    title: "Treat all blood and body fluids as infectious",
    jurisdictions: ["AU", "NZ"],
    when: { fact: "bloodOrBodyFluids", op: "truthy" },
    severity: "required",
    action: {
      itemType: "bio_ppe_and_sharps_sweep",
      description: "Bloodborne-pathogen PPE for every worker and a sharps sweep before handling",
      unit: "worker-day",
    },
    mechanism:
      "Infection status of the source is never known on site, so every fluid is handled as if it carries bloodborne pathogens; sharps are the injury most likely to cause an actual infection.",
    verification: {
      method: "PPE register and sharps sweep sign-off",
      criterion: "Sweep completed and signed before handling; every worker recorded with the PPE set",
    },
    sources: ["iicrc.s540"],
    tier: "standard",
    agents: ["bloodborne pathogens"],
  },
  {
    id: "bio.porous-removal@1",
    domain: "biohazard",
    title: "Remove porous materials saturated with fluids",
    jurisdictions: ["AU", "NZ"],
    when: { all: [{ fact: "bloodOrBodyFluids", op: "truthy" }, { fact: "porousMaterialsAffected", op: "truthy" }] },
    severity: "required",
    action: {
      itemType: "bio_porous_removal",
      description: "Remove and package saturated porous materials as clinical waste",
      unit: "m²",
      quantityFact: "affectedAreaM2",
    },
    mechanism:
      "Fluids wick well beyond the visible stain into underlay, subfloor and wall linings; surface cleaning leaves both pathogens and an odour source behind.",
    verification: {
      method: "Photo record and clinical-waste transport docket",
      criterion: "All saturated porous material removed; waste docket from a licensed transporter on file",
    },
    sources: ["iicrc.s540"],
    tier: "standard",
  },
  {
    id: "bio.decomposition-migration@1",
    domain: "biohazard",
    title: "Follow decomposition fluids to where they stopped",
    jurisdictions: ["AU", "NZ"],
    when: { fact: "decomposition", op: "truthy" },
    severity: "required",
    action: {
      itemType: "bio_fluid_migration_tracing",
      description: "Trace and remove fluid migration into subfloor, joists and lower levels before deodorisation",
    },
    mechanism:
      "Odour cannot be fixed while its source remains; decomposition fluids travel through floor joints into framing and the room below, so deodorising before source removal always fails.",
    verification: {
      method: "Inspection of subfloor and framing, then odour check after removal",
      criterion: "No fluid staining left in structure and no decomposition odour at handover",
    },
    sources: ["iicrc.s540"],
    tier: "standard",
  },
  {
    id: "bio.au.artg-disinfectant@1",
    domain: "biohazard",
    title: "Disinfect with an ARTG-listed product for the claim relied on",
    jurisdictions: ["AU"],
    when: { fact: "bloodOrBodyFluids", op: "truthy" },
    severity: "required",
    action: {
      itemType: "bio_disinfection",
      description: "Clean, then disinfect with a product whose specific claim is listed on the ARTG",
    },
    mechanism:
      "Organic soil neutralises disinfectants, so cleaning comes first; the product's specific claim must be ARTG-listed so the report can name what it was tested to kill.",
    verification: {
      method: "Product record: ARTG number, claim relied on, contact time",
      criterion: "Applied to cleaned surfaces for the full label contact time",
    },
    sources: ["au.tga-disinfectant-claims", "iicrc.s540"],
    tier: "government",
  },
];

export const FIRE_ATOMS: readonly KnowledgeAtom[] = [
  {
    id: "fire.protein-residue@1",
    domain: "fire_smoke",
    title: "Protein fires leave near-invisible residue with heavy odour",
    jurisdictions: ["AU", "NZ"],
    when: { fact: "fireResidueType", op: "eq", value: "protein" },
    severity: "required",
    action: {
      itemType: "fire_protein_residue_clean",
      description: "Enzyme/degreaser cleaning of all surfaces in the smoke path, including those that look clean",
    },
    mechanism:
      "Burnt food produces a thin, greasy, amber film that is hard to see but holds strong odour; if only visibly soiled surfaces are cleaned, the odour comes back and the job is disputed.",
    verification: {
      method: "Odour check and white-cloth wipe test on cleaned surfaces in the smoke path",
      criterion: "No residue transfer to the cloth and no protein odour at handover",
    },
    sources: ["iicrc.s700"],
    tier: "standard",
  },
  {
    id: "fire.synthetic-corrosion@1",
    domain: "fire_smoke",
    title: "Burnt plastics make acidic residue — clean metals and electronics fast",
    jurisdictions: ["AU", "NZ"],
    when: {
      all: [
        { fact: "fireResidueType", op: "in", value: ["synthetic", "mixed"] },
        { fact: "electronicsExposed", op: "truthy" },
      ],
    },
    severity: "required",
    action: {
      itemType: "fire_corrosion_mitigation",
      description: "Priority cleaning/neutralising of metal fittings and electronics; refer electronics to specialist restoration",
    },
    mechanism:
      "PVC and other halogenated plastics release hydrogen chloride when they burn; with humidity it forms acid on metal surfaces and corrosion progresses over days, so speed directly decides what is restorable.",
    verification: {
      method: "Visual inspection of metals and electronics after cleaning; specialist report for electronics",
      criterion: "No active corrosion bloom on cleaned metals; electronics assessed by a specialist",
    },
    sources: ["iicrc.s700"],
    tier: "standard",
    agents: ["hydrogen chloride"],
  },
  {
    id: "fire.dry-clean-first@1",
    domain: "fire_smoke",
    title: "Dry-clean soot from porous surfaces before any wet cleaning",
    jurisdictions: ["AU", "NZ"],
    when: { all: [fireSmoke, { fact: "sootOnPorousSurfaces", op: "truthy" }] },
    severity: "required",
    action: {
      itemType: "fire_dry_soot_removal",
      description: "HEPA vacuum and dry chemical-sponge soot removal, then test-clean before wet methods",
      unit: "m²",
      quantityFact: "affectedAreaM2",
    },
    mechanism:
      "Water drives fine soot deeper into porous plaster and fabric and can set a permanent stain; removing loose particulate dry first saves surfaces that would otherwise need replacing.",
    verification: {
      method: "Dry-sponge test patch before and after, then white-cloth wipe test",
      criterion: "Loose soot removed with no smearing before any wet cleaning starts",
    },
    sources: ["iicrc.s700"],
    tier: "standard",
  },
  {
    id: "fire.soot-respiratory-protection@1",
    domain: "fire_smoke",
    title: "Respiratory protection for soot work",
    jurisdictions: ["AU", "NZ"],
    when: fireSmoke,
    severity: "required",
    action: {
      itemType: "fire_respiratory_protection",
      description: "Fitted particulate respirators (P2 minimum) for all soot removal",
      unit: "worker-day",
    },
    mechanism:
      "Soot is fine particulate that carries polycyclic aromatic hydrocarbons such as benzo[a]pyrene, a known human carcinogen; the dose comes mainly from inhaling dust during removal.",
    verification: {
      method: "Respirator fit-test record per worker",
      criterion: "Every worker on soot removal has a current fit test for the respirator used",
    },
    sources: ["iicrc.s700"],
    tier: "standard",
    agents: ["benzo[a]pyrene", "PAHs", "fine particulate"],
  },
  {
    id: "fire.ozone-unoccupied-only@1",
    domain: "fire_smoke",
    title: "Ozone deodorisation only in unoccupied spaces",
    jurisdictions: ["AU", "NZ"],
    when: { all: [fireSmoke, { fact: "occupiedDuringWorks", op: "truthy" }] },
    severity: "required",
    action: {
      itemType: "fire_deodorisation_occupied_safe",
      description: "Use hydroxyl or thermal methods in occupied areas; ozone only with the space vacated and ventilated after",
    },
    mechanism:
      "Ozone oxidises odour molecules but is itself a lung irritant at the concentrations that work, so it cannot be used where people, pets or plants remain.",
    verification: {
      method: "Occupancy log and ventilation record for each ozone run",
      criterion: "No person or animal present during ozone use; space ventilated before re-entry",
    },
    sources: ["iicrc.s700"],
    tier: "standard",
    agents: ["ozone"],
  },
  {
    id: "fire.hvac-clean@1",
    domain: "fire_smoke",
    title: "Smoke through the air-conditioning means cleaning the system",
    jurisdictions: ["AU", "NZ"],
    when: { all: [fireSmoke, { fact: "hvacAffected", op: "truthy" }] },
    severity: "required",
    action: {
      itemType: "fire_hvac_inspection_clean",
      description: "Inspect and clean ductwork, coils and filters; replace filters",
    },
    mechanism:
      "A running system pulls smoke residue into ducts and redistributes soot and odour to every room each time it starts — cleaning rooms without the ducts does not hold.",
    verification: {
      method: "Before-and-after photos of ducts and coils; filter replacement record",
      criterion: "Duct and coil surfaces visibly free of soot; new filters fitted",
    },
    sources: ["iicrc.s700"],
    tier: "standard",
  },
];

export const CROSS_HAZARD_ATOMS: readonly KnowledgeAtom[] = [
  ...(["AU", "NZ"] as const).map(
    (j): KnowledgeAtom => ({
      id: `cross.${j.toLowerCase()}.asbestos-presumption@2`,
      domain: "cross_hazard",
      title: "Older building: identify asbestos before disturbing materials",
      jurisdictions: [j],
      when: {
        all: [
          { fact: "yearBuilt", op: "lt", value: presumptionYear("asbestos", j) },
          { any: [{ fact: "materialsToBeDisturbed", op: "truthy" }, fireSmoke] },
        ],
      },
      severity: "stop_work",
      action: {
        itemType: "cross_asbestos_assessment",
        description: "Asbestos identification by a competent person before cutting, drilling or removing materials",
      },
      mechanism:
        "A building constructed before the jurisdiction's asbestos presumption date (held in the regulatory registry) must be treated as possibly containing asbestos until tested. Water, fire and demolition all damage it, and disturbance releases the fibres that cause mesothelioma.",
      verification: {
        method: "Written asbestos identification before disturbance; clearance certificate if removal occurs",
        criterion: "Identification on file before work; clearance issued by a licensed assessor after any removal",
      },
      sources: [`reg.asbestos-presumption.${j.toLowerCase()}`],
      tier: "government",
      agents: ["asbestos fibres"],
    }),
  ),
  ...(["AU", "NZ"] as const).map(
    (j): KnowledgeAtom => ({
      id: `cross.${j.toLowerCase()}.lead-presumption@2`,
      domain: "cross_hazard",
      title: "Older building: treat paint as lead until tested",
      jurisdictions: [j],
      when: {
        all: [
          { fact: "yearBuilt", op: "lt", value: presumptionYear("lead", j) },
          { fact: "paintedSurfacesDisturbed", op: "truthy" },
        ],
      },
      severity: "required",
      action: {
        itemType: "cross_lead_paint_controls",
        description: "Lead paint test, or lead-safe work methods (wet methods, no dry sanding or open flame) and dust containment",
      },
      mechanism:
        "Paint on a building constructed before the jurisdiction's lead presumption date (held in the regulatory registry) is presumed to contain lead; sanding, scraping and heat create fine lead dust that settles and is swallowed, with children and pregnant occupants most at risk. A later build year is not a clearance, so test where in doubt.",
      verification: {
        method: "Lead test result or lead-safe method record, then post-work clean-up check",
        criterion: "Work area left free of visible paint debris and dust after HEPA vacuum and wet wipe",
      },
      sources: [`reg.lead-presumption.${j.toLowerCase()}`],
      tier: "government",
      agents: ["lead"],
    }),
  ),
  {
    id: "cross.electrical-isolation@1",
    domain: "cross_hazard",
    title: "Isolate power when water reaches electrics",
    jurisdictions: ["AU", "NZ"],
    when: { fact: "electricsWet", op: "truthy" },
    severity: "stop_work",
    action: {
      itemType: "cross_electrical_isolation",
      description: "Isolate affected circuits; licensed electrician to test before re-energising",
    },
    mechanism:
      "Water bridges live and earth paths in fittings and cables; equipment brought in for drying draws more current through the same circuits.",
    verification: {
      method: "Licensed electrician's test result before re-energising",
      criterion: "Affected circuits tested safe by a licensed electrician before power is restored",
    },
    sources: ["trade.practice"],
    tier: "industry_practice",
  },
  {
    id: "cross.sagging-ceiling@1",
    domain: "cross_hazard",
    title: "Sagging ceiling: exclusion zone and controlled drain",
    jurisdictions: ["AU", "NZ"],
    when: { fact: "ceilingSagging", op: "truthy" },
    severity: "stop_work",
    action: {
      itemType: "cross_ceiling_make_safe",
      description: "Exclusion zone under the sag; controlled puncture and drain or propping before other work",
    },
    mechanism:
      "Saturated plasterboard loses most of its strength and fails suddenly under the weight of retained water.",
    sources: ["trade.practice"],
    tier: "industry_practice",
  },
];
