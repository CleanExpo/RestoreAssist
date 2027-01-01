/**
 * The one owner of every import limit (RA-9215).
 *
 * A reader reads; it never cuts. It hands over everything it found, and
 * `finishProposal` applies the limits and tells the owner what each one left
 * out. The save (confirm.ts) uses the same limits and refuses, never trims. A
 * limit written anywhere else can lose part of a file in silence.
 */
import { sourceRefOf, type ImportProposal, type ProposedRequirement } from "./types";

export const IMPORT_LIMITS = {
  rows: 5_000,
  requirements: 200,
  requirementText: 1_000,
  xeroCategories: 100,
  libraryName: 120,
} as const;

/** The file opened, or failed to open, with nothing in it we can read. */
export class UnreadableFileError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "UnreadableFileError";
  }
}

export const requirementFits = (r: ProposedRequirement): boolean =>
  r.text.length <= IMPORT_LIMITS.requirementText &&
  (r.source.kind !== "pdf" || r.source.quote.length <= IMPORT_LIMITS.requirementText);

/** Price lists are kept to the cent. */
export const toCents = (amount: number): number => Math.round(amount * 100) / 100;

/** Applies the limits to everything a reader found, and says what they left out. */
export function finishProposal(read: ImportProposal): ImportProposal {
  const unread = [...read.unread];

  const rows = read.rows.slice(0, IMPORT_LIMITS.rows).map((r) =>
    r.amount !== null && Math.abs(toCents(r.amount) - r.amount) > 1e-6
      ? {
          ...r,
          warnings: [
            ...r.warnings,
            `The file says ${r.amount}. Prices are kept to the cent, so it will be rounded to $${toCents(r.amount).toFixed(2)}`,
          ],
        }
      : r,
  );
  const over = read.rows.length - rows.length;
  if (over > 0) {
    unread.push(
      `A price list holds ${IMPORT_LIMITS.rows.toLocaleString("en-AU")} lines. The file has ${over} more, left out from ${sourceRefOf(read.rows[rows.length].source)} on. Import those as a second file.`,
    );
  }

  const requirements = read.requirements.filter(requirementFits).slice(0, IMPORT_LIMITS.requirements);
  const terms = read.requirements.length - requirements.length;
  if (terms > 0) {
    unread.push(
      `${terms} contract ${terms === 1 ? "term was" : "terms were"} left out, for length or because there are more than ${IMPORT_LIMITS.requirements}. Check the contract itself.`,
    );
  }
  if (rows.length === 0 && requirements.length > 0) {
    unread.push(
      `We found no price lines. The file has contract terms (${requirements.length}), but they can only be saved with a price list.`,
    );
  }
  return { ...read, rows, requirements, unread: Array.from(new Set(unread)) };
}
