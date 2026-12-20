/**
 * Knowledge Factory — source registry.
 *
 * Every atom cites ids from this list. Government sources were checked live on
 * 20/12/2026 (URLs below). IICRC citations come from standardCite() so the
 * edition is owned in one place (lib/nir-standards-mapping.ts).
 */

import { standardCite } from "@/lib/nir-standards-mapping";
import type { Source } from "./types";

export const SOURCES: Record<string, Source> = {
  "iicrc.s500": {
    id: "iicrc.s500",
    title: "Water damage restoration standard",
    publisher: "IICRC / Standards Australia",
    citation: standardCite("S500"),
    tier: "standard",
    jurisdictions: ["AU", "NZ"],
  },
  "iicrc.s520": {
    id: "iicrc.s520",
    title: "Mould remediation standard",
    publisher: "IICRC",
    citation: standardCite("S520"),
    tier: "standard",
    jurisdictions: ["AU", "NZ"],
  },
  "iicrc.s540": {
    id: "iicrc.s540",
    title: "Trauma and crime scene cleanup standard",
    publisher: "IICRC",
    citation: standardCite("S540"),
    tier: "standard",
    jurisdictions: ["AU", "NZ"],
  },
  "iicrc.s700": {
    id: "iicrc.s700",
    title: "Fire and smoke damage restoration standard",
    publisher: "IICRC",
    citation: standardCite("S700"),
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
  "au.asbestos-safety-agency": {
    id: "au.asbestos-safety-agency",
    title: "Asbestos in the home — built or renovated before 1990",
    publisher: "Asbestos and Silica Safety and Eradication Agency",
    url: "https://www.asbestossafety.gov.au/node/41/diy-removal-requirements",
    tier: "government",
    jurisdictions: ["AU"],
  },
  "au.lead-alert": {
    id: "au.lead-alert",
    title: "Lead Alert: The six step guide to painting your home (5th ed.)",
    publisher: "Commonwealth of Australia",
    year: 2016,
    url: "https://www.agriculture.gov.au/sites/default/files/documents/lead-paint-fifth-edition.pdf",
    tier: "government",
    jurisdictions: ["AU"],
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
  "trade.practice": {
    id: "trade.practice",
    title: "Established restoration trade practice",
    publisher: "RestoreAssist / CARSI curriculum",
    tier: "industry_practice",
    jurisdictions: ["AU", "NZ"],
  },
};

export function getSource(id: string): Source {
  const s = SOURCES[id];
  if (!s) throw new Error(`Unknown knowledge source: ${id}`);
  return s;
}
