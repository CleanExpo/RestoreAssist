/**
 * Knowledge Factory — source registry.
 *
 * Every atom cites ids from this list. Government sources were checked live on
 * 20/12/2026 (URLs below). IICRC citations are resolved per jurisdiction by
 * applicableStandard() (lib/nir-standards-mapping.ts), which owns the editions.
 */

import { regulation } from "@/lib/compliance/regulatory-registry";
import { applicableStandard } from "@/lib/nir-standards-mapping";
import type { Jurisdiction, Source } from "./types";

/** A source backed by a regulatory-registry entry (instrument, URL, verified date). */
function fromRegistry(key: string, registryId: string, j: Jurisdiction): Source {
  const r = regulation(registryId);
  return {
    id: key,
    title: r.instrument,
    publisher: `Regulatory registry ${r.id} (verified ${r.verifiedAt})`,
    url: r.sourceUrl,
    tier: "government",
    jurisdictions: [j],
  };
}

export const SOURCES: Record<string, Source> = {
  "iicrc.s500": {
    id: "iicrc.s500",
    title: "Water damage restoration standard",
    publisher: "IICRC / Standards Australia",
    standard: "S500",
    tier: "standard",
    jurisdictions: ["AU", "NZ"],
  },
  "iicrc.s520": {
    id: "iicrc.s520",
    title: "Mould remediation standard",
    publisher: "IICRC",
    standard: "S520",
    tier: "standard",
    jurisdictions: ["AU", "NZ"],
  },
  "iicrc.s540": {
    id: "iicrc.s540",
    title: "Trauma and crime scene cleanup standard",
    publisher: "IICRC",
    standard: "S540",
    tier: "standard",
    jurisdictions: ["AU", "NZ"],
  },
  "iicrc.s700": {
    id: "iicrc.s700",
    title: "Fire and smoke damage restoration standard",
    publisher: "IICRC",
    standard: "S700",
    tier: "standard",
    jurisdictions: ["AU", "NZ"],
  },
  "au.clandestine-guidelines-2011": {
    id: "au.clandestine-guidelines-2011",
    title: "Clandestine Drug Laboratory Remediation Guidelines",
    publisher: "Australian Government (Attorney-General's Department / ACC)",
    year: 2011,
    url: "https://www.ag.gov.au/crime/publications/clandestine-drug-laboratory-remediation-guidelines",
    tier: "government",
    jurisdictions: ["AU"],
  },
  "au.enhealth-clandestine": {
    id: "au.enhealth-clandestine",
    title: "enHealth Guidance on Clandestine Drug Laboratories and Public Health Risks",
    publisher: "enHealth (Australian Government)",
    url: "https://www.health.gov.au/sites/default/files/documents/2022/07/enhealth-guidance-guidance-on-clandestine-drug-laboratories-and-public-health-risks.pdf",
    tier: "government",
    jurisdictions: ["AU"],
  },
  "au.wa-health-illicit-drug": {
    id: "au.wa-health-illicit-drug",
    title: "Illicit drug management guidance / Meth smokehouse research",
    publisher: "WA Department of Health",
    url: "https://www.health.wa.gov.au/Articles/J_M/Methylamphetamine-Smoke-House-Research-Report",
    tier: "government",
    jurisdictions: ["AU"],
  },
  "nz.nzs8510-2017": {
    id: "nz.nzs8510-2017",
    title: "NZS 8510:2017 Testing and decontamination of methamphetamine-contaminated properties",
    publisher: "Standards New Zealand",
    year: 2017,
    url: "https://www.standards.govt.nz/sponsored-standards/testing-and-decontamination-of-methamphetamine-contaminated-properties",
    tier: "standard",
    jurisdictions: ["NZ"],
  },
  "nz.hud-meth-regulations": {
    id: "nz.hud-meth-regulations",
    title: "Regulation of methamphetamine contamination in rental housing",
    publisher: "NZ Ministry of Housing and Urban Development",
    url: "https://www.hud.govt.nz/our-work/methamphetamine-regulations",
    tier: "government",
    jurisdictions: ["NZ"],
  },
  "nz.tenancy-meth": {
    id: "nz.tenancy-meth",
    title: "Meth testing and decontamination",
    publisher: "Tenancy Services (NZ MBIE)",
    url: "https://www.tenancy.govt.nz/maintenance-and-inspections/meth-and-rental-properties/meth-testing-decontamination/",
    tier: "government",
    jurisdictions: ["NZ"],
  },
  "au.tga-disinfectant-claims": {
    id: "au.tga-disinfectant-claims",
    title: "Disinfectant claim guide — specific and non-specific claims",
    publisher: "Therapeutic Goods Administration",
    url: "https://www.tga.gov.au/resources/resource/reference-material/disinfectant-claim-guide-specific-claims-and-non-specific-claims",
    tier: "government",
    jurisdictions: ["AU"],
  },
  "lit.meth-field-tests": {
    id: "lit.meth-field-tests",
    title: "Accuracy of presumptive methamphetamine surface test kits against the 0.5 µg/100 cm² guideline",
    publisher: "Journal of Chemical Health & Safety (Taylor & Francis)",
    year: 2023,
    url: "https://doi.org/10.1080/24734306.2023.2238154",
    tier: "peer_reviewed",
    jurisdictions: ["AU", "NZ"],
  },
  "lit.meth-au-levels": {
    id: "lit.meth-au-levels",
    title: "Residential and commercial methamphetamine investigation levels in Australia",
    publisher: "PMC (peer-reviewed review)",
    url: "https://pmc.ncbi.nlm.nih.gov/articles/PMC6801772",
    tier: "peer_reviewed",
    jurisdictions: ["AU"],
  },
  // ── Added in round 2 (21/12/2026); each URL fetched and read that day ──
  "au.wa-health-mould-2024": {
    id: "au.wa-health-mould-2024",
    title:
      "Guidelines for managing mould and dampness related public health risks in buildings (simple vs complex contamination: over about 1 m², HVAC involvement or Category 3 water makes it complex; isolate and hold under negative pressure)",
    publisher: "WA Department of Health",
    year: 2024,
    url: "https://smhs.health.wa.gov.au/~/media/Corp/Documents/Health-for/Mould/Guidelines-for-Managing-Mould-and-Dampness-Related-Public-Health-Risks-in-BuildingsV20.pdf",
    tier: "government",
    jurisdictions: ["AU"],
  },
  "au.worksafe-qld-mould": {
    id: "au.worksafe-qld-mould",
    title: "Managing mould (job size by area; seal or shut down HVAC serving the area; negative pressure enclosure for greater containment)",
    publisher: "WorkSafe Queensland",
    url: "https://www.worksafe.qld.gov.au/safety-and-prevention/hazards/hazardous-exposures/biological-hazards/managing-mould",
    tier: "government",
    jurisdictions: ["AU"],
  },
  "nz.esr-mould-decontamination-2019": {
    id: "nz.esr-mould-decontamination-2019",
    title: "Decontamination of mould-affected environments: advice and evidence of efficacy (Client Report FW19022, prepared for the Ministry of Health)",
    publisher: "Institute of Environmental Science and Research (ESR)",
    year: 2019,
    url: "https://www.phfscience.nz/media/4ekpwd2h/decontamination-mould-affected-environments-esr-june-2019.pdf",
    tier: "government",
    jurisdictions: ["NZ"],
  },
  "nz.worksafe-mould": {
    id: "nz.worksafe-mould",
    title: "Preventing and cleaning up mould after a natural event or emergency (HEPA-filtered vacuum, then wipe down surfaces)",
    publisher: "WorkSafe New Zealand",
    url: "https://www.worksafe.govt.nz/topic-and-industry/natural-events-and-emergencies/preventing-and-cleaning-up-mould-after-a-natural-event-or-emergency/",
    tier: "government",
    jurisdictions: ["NZ"],
  },
  "ext.ncsu-water-damaged-carpets": {
    id: "ext.ncsu-water-damaged-carpets",
    title:
      "Water-damaged carpets and rugs (padding soaked by grey or black water is removed with no exceptions; grey-water carpet may be professionally cleaned) — overseas extension guidance, supporting evidence only",
    publisher: "NC State Extension (revised 2024)",
    year: 2024,
    url: "https://content.ces.ncsu.edu/water-damaged-carpets-and-rugs",
    tier: "industry_practice",
    jurisdictions: ["AU", "NZ"],
  },
  "reg.asbestos-presumption.au": fromRegistry("reg.asbestos-presumption.au", "asbestos.presumption-year.au", "AU"),
  "reg.asbestos-presumption.nz": fromRegistry("reg.asbestos-presumption.nz", "asbestos.presumption-year.nz", "NZ"),
  "reg.lead-presumption.au": fromRegistry("reg.lead-presumption.au", "lead.presumption-year.au", "AU"),
  "reg.lead-presumption.nz": fromRegistry("reg.lead-presumption.nz", "lead.presumption-year.nz", "NZ"),
  "trade.practice": {
    id: "trade.practice",
    title: "Established restoration trade practice",
    publisher: "RestoreAssist / CARSI curriculum",
    tier: "industry_practice",
    jurisdictions: ["AU", "NZ"],
  },
};

/** Human-readable citation for a source in a given jurisdiction. */
export function citeSource(id: string, j: Jurisdiction): string {
  const s = getSource(id);
  if (s.standard) return applicableStandard(s.standard, j);
  return `${s.publisher}${s.year ? ` (${s.year})` : ""} — ${s.title}`;
}

export function getSource(id: string): Source {
  const s = SOURCES[id];
  if (!s) throw new Error(`Unknown knowledge source: ${id}`);
  return s;
}
