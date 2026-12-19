/**
 * Agentic onboarding, phase 1: "Import your pricing and contracts".
 *
 * A business uploads its own schedule of rates (spreadsheet or PDF contract).
 * RestoreAssist turns it into a PROPOSED price list the owner checks and edits
 * before anything is saved. Nothing in this folder writes to the database; the
 * confirm route is the only writer.
 *
 * Founder direction (Phill McGurk, 17/12/2026): remove double and triple
 * handling at setup. Every proposed row cites where it came from, and a rate is
 * never invented: a row whose price can't be found in the source is proposed
 * with no price and flagged.
 */

/** How the source states tax for a line. */
export type ProposedGstTreatment =
  | "exclusive" // price is before GST
  | "inclusive" // price already includes GST
  | "gst_free" // no GST applies
  | "unknown"; // the source doesn't say; the owner picks

/** Where a proposed row came from, so the owner can check it against the file. */
export type RowSource =
  | { kind: "sheet"; sheet: string; row: number }
  | { kind: "pdf"; page: number | null; quote: string };

export interface ProposedRateRow {
  /** The source's own line code (e.g. "DRY-101"), if it has one. */
  code: string | null;
  description: string;
  /** Blank when the source gives none: the owner fills it in before saving. */
  unit: string;
  /** Price as written in the source, or null when it couldn't be read. Never guessed. */
  amount: number | null;
  gst: ProposedGstTreatment;
  category: string;
  source: RowSource;
  /** Plain-English reasons the owner should look at this row before saving. */
  warnings: string[];
}

/** A contract term worth knowing at setup (photos, report format, payment terms). */
export interface ProposedRequirement {
  kind: "payment_terms" | "evidence" | "report" | "other";
  text: string;
  source: RowSource;
}

export interface ImportProposal {
  fileName: string;
  fileKind: "csv" | "xlsx" | "pdf";
  rows: ProposedRateRow[];
  requirements: ProposedRequirement[];
  /** Rows the reader skipped (blank, headings), counted for honesty. Totals are named in `unread`. */
  skippedRows: number;
  /**
   * Plain-English notes on parts of the file that are NOT in the proposal
   * (pages, worksheets, columns, lines past a limit). Kept apart from `skippedRows` so a failed read never looks
   * like a heading that was rightly passed over (RA-9215).
   */
  unread: string[];
  /** True when the AI read the file (PDF); false for a spreadsheet read by rules. */
  usedAi: boolean;
}

/** Client types a business can set up (private job, commercial job, insurer...). */
export const CLIENT_KINDS = ["PRIVATE", "COMMERCIAL", "INSURER", "OTHER"] as const;
export type ClientKindValue = (typeof CLIENT_KINDS)[number];

/** A short source label kept on each saved line: "Rates!12", "p.3" or "PDF". */
export function sourceRefOf(source: RowSource): string {
  return source.kind === "sheet" ? `${source.sheet}!${source.row}` : source.page ? `p.${source.page}` : "PDF";
}
