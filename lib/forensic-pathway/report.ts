/**
 * Forensic job report in the proven section order. A section with no facts is
 * left out; nothing is invented and no placeholder may reach the document.
 */
import { assertNoPlaceholder } from "./placeholder-guard";
import { captureDate, type PhotoTriage } from "./photos";

export const FORENSIC_REPORT_SECTIONS = [
  "Summary",
  "Instruction received",
  "Before",
  "During",
  "Waste and disposal",
  "After",
  "Photo record",
  "Scheduled next visit",
  "Site access",
  "Sign-off",
] as const;

export interface ForensicReportFacts {
  instruction?: { receivedOn: string; priority?: string };
  summary?: string;
  before?: string[];
  during?: string[];
  waste?: string[];
  after?: string[];
  photos: PhotoTriage;
  nextVisit?: { date: string; purpose: string };
  siteAccess?: string;
  signOff?: { name: string; date: string };
}

export interface ReportSection {
  title: (typeof FORENSIC_REPORT_SECTIONS)[number];
  lines: string[];
}

const clean = (xs: string[] | undefined) => (xs ?? []).map((x) => x.trim()).filter(Boolean);

function photoRecord(photos: PhotoTriage): string[] {
  const out: string[] = [];
  for (const [phase, heading] of [["before", "Before"], ["during", "During"], ["after", "After"]] as const) {
    const inPhase = photos.included.filter((p) => p.phase === phase);
    if (!inPhase.length) continue;
    out.push(heading);
    let day = "";
    for (const p of inPhase) {
      const d = captureDate(p.takenAt);
      if (d !== day) {
        out.push(d);
        day = d;
      }
      out.push(`- ${p.caption.trim()}`);
    }
  }
  return out;
}

export function buildForensicReport(facts: ForensicReportFacts): { sections: ReportSection[] } {
  if (facts.photos.unreviewed.length > 0) {
    throw new Error(
      `${facts.photos.unreviewed.length} photo(s) unreviewed: mark each relevant or unrelated before the report`,
    );
  }
  const instruction = facts.instruction
    ? [
        `Instruction received on ${facts.instruction.receivedOn}${
          facts.instruction.priority ? `, priority ${facts.instruction.priority}` : ""
        }.`,
      ]
    : [];
  const byTitle: Record<ReportSection["title"], string[]> = {
    Summary: facts.summary?.trim() ? [facts.summary.trim()] : [],
    "Instruction received": instruction,
    Before: clean(facts.before),
    During: clean(facts.during),
    "Waste and disposal": clean(facts.waste),
    After: clean(facts.after),
    "Photo record": photoRecord(facts.photos),
    "Scheduled next visit": facts.nextVisit
      ? [`${facts.nextVisit.date}: ${facts.nextVisit.purpose.trim()}`]
      : [],
    "Site access": facts.siteAccess?.trim() ? [facts.siteAccess.trim()] : [],
    "Sign-off": facts.signOff ? [`${facts.signOff.name}, ${facts.signOff.date}`] : [],
  };
  const sections: ReportSection[] = [];
  for (const title of FORENSIC_REPORT_SECTIONS) {
    const lines = byTitle[title];
    if (!lines.length) continue;
    assertNoPlaceholder(`report section "${title}"`, lines.join("\n"));
    sections.push({ title, lines });
  }
  return { sections };
}
