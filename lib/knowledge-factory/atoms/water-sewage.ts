/**
 * Water (Category 1–2) and sewage (Category 3) atoms.
 */

import type { KnowledgeAtom } from "../types";

const cat3 = { fact: "waterCategory", op: "eq", value: "3" } as const;

export const WATER_ATOMS: readonly KnowledgeAtom[] = [
  {
    id: "water.category-deteriorates-with-time@1",
    domain: "water",
    title: "Clean water left standing is re-assessed as grey water",
    jurisdictions: ["AU", "NZ"],
    when: {
      all: [
        { fact: "waterCategory", op: "eq", value: "1" },
        { fact: "hoursSinceLoss", op: "gt", value: 48 },
      ],
    },
    severity: "required",
    action: {
      itemType: "water_category_reassessment",
      description: "Re-assess water category; treat as Category 2 unless evidence shows otherwise",
    },
    mechanism:
      "Clean water picks up soil, building-material leachate and microbial growth as it sits in warm cavities; after about two days the contamination risk of a 'clean' loss is no longer that of clean water, and the scope and PPE should follow the real risk.",
    sources: ["iicrc.s500"],
    tier: "standard",
  },
  {
    id: "water.grey-water-deteriorates@1",
    domain: "water",
    title: "Grey water left standing is re-assessed as black water",
    jurisdictions: ["AU", "NZ"],
    when: {
      all: [
        { fact: "waterCategory", op: "eq", value: "2" },
        { fact: "hoursSinceLoss", op: "gt", value: 48 },
      ],
    },
    severity: "required",
    action: {
      itemType: "water_category_reassessment",
      description: "Re-assess water category; grey water left standing is treated as Category 3 unless evidence shows otherwise",
    },
    mechanism:
      "Grey water already carries organic matter and bacteria. Left standing in warm cavities and underlay, those bacteria multiply on the organic load, so after about two days the risk is closer to black water than to the grey water first reported. Scoping it as Category 3 until the evidence says otherwise keeps removal decisions and PPE in line with the real risk.",
    verification: {
      method: "Written category re-assessment with the evidence relied on (source, elapsed time, odour, visible contamination)",
      criterion: "Category recorded with its reasons before removal decisions are made",
    },
    sources: ["iicrc.s500"],
    tier: "standard",
  },
  {
    id: "water.cat2-porous-removal@1",
    domain: "water",
    title: "Category 2: underlay goes, other porous materials are assessed",
    jurisdictions: ["AU", "NZ"],
    when: {
      all: [
        { fact: "waterCategory", op: "eq", value: "2" },
        { fact: "porousMaterialsAffected", op: "truthy" },
      ],
    },
    severity: "required",
    action: {
      itemType: "water_cat2_porous_removal",
      description: "Remove wet underlay and assess Category 2-affected porous materials for removal or cleaning",
      unit: "m²",
      quantityFact: "affectedAreaM2",
    },
    mechanism:
      "Grey water carries bacteria and organic soil into every porous layer it soaks. Underlay is a thick open-cell sponge that cannot be cleaned through its depth, so it is removed. Carpet face fibres can be reached by hot-water extraction and cleaning, so carpet and similar materials are assessed and may be cleaned and kept; anything that cannot be cleaned through its full depth is removed, as for Category 3.",
    verification: {
      method: "Photo record of underlay removal and of the cleaning method used on any retained porous material, with moisture readings",
      criterion: "No Category 2-affected underlay remains; every retained porous item has a recorded cleaning method and reads within the dry reference",
    },
    sources: ["iicrc.s500", "ext.ncsu-water-damaged-carpets"],
    tier: "standard",
    agents: ["bacteria", "organic soil"],
  },
  {
    id: "water.class4-specialty-drying@1",
    domain: "water",
    title: "Dense materials need specialty drying",
    jurisdictions: ["AU", "NZ"],
    when: { fact: "waterClass", op: "eq", value: "4" },
    severity: "required",
    action: {
      itemType: "water_specialty_drying",
      description: "Low-grain-refrigerant or desiccant dehumidification with targeted/injection drying for dense materials",
    },
    mechanism:
      "Hardwood, masonry and solid plaster release bound water slowly, so drying is limited by vapour diffusion out of the material, not by air movement over it. Very dry air and directed airflow raise the vapour-pressure difference that drives that diffusion.",
    verification: {
      method: "Moisture readings on the dense material, logged daily",
      criterion: "Readings fall each day and reach the unaffected-reference range; any plateau triggers an equipment change",
    },
    sources: ["iicrc.s500"],
    tier: "standard",
  },
  {
    id: "water.dry-standard-reference@1",
    domain: "water",
    title: "Dry means matching unaffected material, not a guess",
    jurisdictions: ["AU", "NZ"],
    when: { fact: "waterCategory", op: "in", value: ["1", "2", "3"] },
    severity: "required",
    action: {
      itemType: "water_dry_standard_readings",
      description: "Record reference readings on unaffected materials of the same type and dry to that reference",
    },
    mechanism:
      "Each material's normal moisture depends on the building and the local climate, so a fixed number is wrong somewhere in Australia or New Zealand. The same material in an unaffected room is the true target.",
    verification: {
      method: "Moisture meter readings on affected vs unaffected reference material",
      criterion: "Affected readings within the reference range for the same material",
    },
    sources: ["iicrc.s500"],
    tier: "standard",
  },
  {
    id: "water.daily-monitoring@1",
    domain: "water",
    title: "Monitor every drying day",
    jurisdictions: ["AU", "NZ"],
    when: { fact: "waterCategory", op: "in", value: ["1", "2", "3"] },
    severity: "required",
    action: {
      itemType: "water_daily_monitoring",
      description: "Daily psychrometric and moisture readings with equipment adjustment",
      unit: "visit",
    },
    mechanism:
      "Drying conditions change as materials give up water; without daily readings equipment is either under-sized (secondary damage, mould) or left on longer than needed (cost the insurer will challenge).",
    verification: {
      method: "Drying log",
      criterion: "Readings recorded each day until dry standard is met",
    },
    sources: ["iicrc.s500"],
    tier: "standard",
  },
  {
    id: "water.wet-ceiling-insulation@1",
    domain: "water",
    title: "Wet ceiling insulation is removed",
    jurisdictions: ["AU", "NZ"],
    when: { fact: "ceilingInsulationWet", op: "truthy" },
    severity: "required",
    action: {
      itemType: "water_insulation_removal",
      description: "Remove and replace wet ceiling insulation",
      unit: "m²",
      quantityFact: "affectedAreaM2",
    },
    mechanism:
      "Batts compress and lose their insulating value when wet, hold water against the ceiling lining and dry very slowly in an unventilated roof space.",
    verification: {
      method: "Photo record and moisture reading of the ceiling lining after removal",
      criterion: "All wet batts removed and the ceiling lining reads within the dry reference before new insulation goes in",
    },
    sources: ["trade.practice"],
    tier: "industry_practice",
  },
];

export const SEWAGE_ATOMS: readonly KnowledgeAtom[] = [
  {
    id: "sewage.porous-removal@1",
    domain: "sewage",
    title: "Porous materials touched by sewage are removed, not dried",
    jurisdictions: ["AU", "NZ"],
    when: { all: [cat3, { fact: "porousMaterialsAffected", op: "truthy" }] },
    severity: "required",
    action: {
      itemType: "sewage_porous_removal",
      description: "Remove and dispose of contaminated carpet, underlay, plasterboard and insulation",
      unit: "m²",
      quantityFact: "affectedAreaM2",
    },
    mechanism:
      "Category 3 water carries gut pathogens that lodge deep in porous fibres where no cleaning or disinfectant can reach reliably; removal is the only verifiable way back to a safe surface.",
    verification: {
      method: "Photo record of removal extent with moisture readings at the cut line",
      criterion: "No Category 3-affected porous material remains, and readings at the cut line are dry",
    },
    sources: ["iicrc.s500"],
    tier: "standard",
    agents: ["enteric bacteria", "enteric viruses", "parasites"],
  },
  {
    id: "sewage.containment@1",
    domain: "sewage",
    title: "Contain the work area",
    jurisdictions: ["AU", "NZ"],
    when: cat3,
    severity: "required",
    action: {
      itemType: "sewage_containment",
      description: "Isolate the work area and set up a clean/dirty transition to stop cross-contamination",
    },
    mechanism:
      "Removal disturbs contaminated material; without a barrier and a controlled exit, crews track pathogens into clean rooms and vehicles.",
    verification: {
      method: "Visual check of barriers and transition zone each day",
      criterion: "Barriers intact, transition zone in use, no tracking into unaffected areas",
    },
    sources: ["iicrc.s500"],
    tier: "standard",
  },
  {
    id: "sewage.ppe@1",
    domain: "sewage",
    title: "Full PPE for Category 3",
    jurisdictions: ["AU", "NZ"],
    when: cat3,
    severity: "required",
    action: {
      itemType: "sewage_ppe",
      description: "Respiratory protection, eye protection, impervious gloves, boots and disposable coveralls for each worker",
      unit: "worker-day",
    },
    mechanism:
      "Exposure routes are splash to eyes and mouth, aerosol during removal, and hand-to-mouth contact; each item of PPE closes one route.",
    verification: {
      method: "PPE register per worker per day",
      criterion: "Every worker in the zone recorded with the full PPE set",
    },
    sources: ["iicrc.s500"],
    tier: "standard",
  },
  {
    id: "sewage.au.artg-disinfectant@1",
    domain: "sewage",
    title: "Use a disinfectant listed for the claim being relied on",
    jurisdictions: ["AU"],
    when: cat3,
    severity: "required",
    action: {
      itemType: "sewage_disinfection",
      description: "Clean, then apply a disinfectant whose label claim (e.g. virucidal) is listed on the ARTG",
      unit: "m²",
      quantityFact: "affectedAreaM2",
    },
    mechanism:
      "Disinfectant only works on cleaned surfaces, and in Australia a 'kills viruses' style claim is a specific claim that requires ARTG listing — so the report can name a product whose claim was actually tested.",
    verification: {
      method: "Product record: ARTG number, claim relied on, dilution and contact time",
      criterion: "Applied to cleaned surfaces at the label dilution for the full label contact time",
    },
    sources: ["au.tga-disinfectant-claims", "iicrc.s500"],
    tier: "government",
  },
  {
    id: "sewage.vulnerable-occupants@1",
    domain: "sewage",
    title: "Vulnerable occupants should not stay in the affected area",
    jurisdictions: ["AU", "NZ"],
    when: { all: [cat3, { fact: "vulnerableOccupants", op: "truthy" }] },
    severity: "recommended",
    action: {
      itemType: "sewage_occupant_relocation_advice",
      description: "Advise relocation of vulnerable occupants from the affected area until clearance",
    },
    mechanism:
      "Infants, older people and immunocompromised people can become seriously ill from doses of gut pathogens that healthy adults shrug off.",
    sources: ["iicrc.s500"],
    tier: "standard",
  },
];
