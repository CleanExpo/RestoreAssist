/**
 * RA-8773: what the bulk ZIP of report PDFs says about itself.
 *
 * One home for the header name, the shape, and the sentence the screen shows,
 * so the route and the Reports page cannot drift. No server import here: the
 * Reports page (a client component) reads the summary with this file.
 *
 * The rule: a partial ZIP is never silent. The reply carries this summary in
 * a header, and the ZIP itself holds a plain text list of what is missing.
 */

export const BULK_ZIP_SUMMARY_HEADER = "X-Bulk-Export-Summary";

/** The plain text list inside the ZIP, present only when something is missing. */
export const BULK_ZIP_MISSING_FILE = "MISSING-REPORTS.txt";

export interface BulkZipFailure {
  /** Report number and client, as the person knows the report. */
  label: string;
  /** Why it is not in the ZIP, in plain words. Never a raw error. */
  reason: string;
}

export interface BulkZipSummary {
  /** How many different reports were asked for. */
  requested: number;
  /** How many PDFs are in the ZIP. */
  included: number;
  /** Reports the person may read whose PDF is not in the ZIP. */
  failed: BulkZipFailure[];
  /**
   * Asked for, but deleted or not available to this person. Counted, never
   * named: the route does not say whether such a report exists.
   */
  notAvailable: number;
}

export function bulkZipMissingCount(summary: BulkZipSummary): number {
  return summary.failed.length + summary.notAvailable;
}

/** Header values must be plain ASCII, so the JSON is percent-encoded. */
export function encodeBulkZipSummary(summary: BulkZipSummary): string {
  return encodeURIComponent(JSON.stringify(summary));
}

const isCount = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= 0;

/** Reads the summary header. Null when it is absent or not what the route writes. */
export function readBulkZipSummary(headers: {
  get(name: string): string | null;
}): BulkZipSummary | null {
  const raw = headers.get(BULK_ZIP_SUMMARY_HEADER);
  if (!raw) return null;
  try {
    const data: unknown = JSON.parse(decodeURIComponent(raw));
    if (typeof data !== "object" || data === null) return null;
    const { requested, included, failed, notAvailable } = data as Record<
      string,
      unknown
    >;
    if (!isCount(requested) || !isCount(included) || !isCount(notAvailable)) {
      return null;
    }
    if (!Array.isArray(failed)) return null;
    const rows: BulkZipFailure[] = [];
    for (const row of failed) {
      if (
        typeof row !== "object" ||
        row === null ||
        typeof (row as BulkZipFailure).label !== "string" ||
        typeof (row as BulkZipFailure).reason !== "string"
      ) {
        return null;
      }
      rows.push({
        label: (row as BulkZipFailure).label,
        reason: (row as BulkZipFailure).reason,
      });
    }
    return { requested, included, failed: rows, notAvailable };
  } catch {
    return null;
  }
}

const reports = (n: number) => `${n} report${n === 1 ? "" : "s"}`;

/**
 * The sentence the screen shows after the ZIP has been saved. It counts what
 * the server put in the ZIP, never what was ticked.
 */
export function bulkZipResultMessage(summary: BulkZipSummary | null): {
  complete: boolean;
  message: string;
} {
  if (!summary) {
    return {
      complete: false,
      message:
        "The ZIP was downloaded, but the server did not say how many reports are in it. Open it and check before you send it on.",
    };
  }
  const missing = bulkZipMissingCount(summary);
  if (missing === 0) {
    return {
      complete: true,
      message: `Downloaded ${reports(summary.included)} as ZIP.`,
    };
  }
  return {
    complete: false,
    message: `Downloaded ${summary.included} of ${reports(summary.requested)}. ${missing} could not be included: see ${BULK_ZIP_MISSING_FILE} inside the ZIP.`,
  };
}

/** The text of MISSING-REPORTS.txt. */
export function missingReportsText(summary: BulkZipSummary): string {
  const lines = [
    "RestoreAssist: reports missing from this ZIP",
    "",
    `Reports asked for: ${summary.requested}`,
    `PDFs in this ZIP: ${summary.included}`,
    `Missing: ${bulkZipMissingCount(summary)}`,
    "",
  ];
  for (const f of summary.failed) {
    lines.push(`- ${f.label}: ${f.reason}`);
  }
  if (summary.notAvailable > 0) {
    lines.push(
      `- ${reports(summary.notAvailable)} could not be found, or you do not have access to ${summary.notAvailable === 1 ? "it" : "them"}.`,
    );
  }
  lines.push("");
  return lines.join("\r\n");
}
