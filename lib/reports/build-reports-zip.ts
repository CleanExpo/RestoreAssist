import { createZipArchive } from "@/lib/exports/create-zip-archive";
import {
  MAX_REPORT_PDF_BYTES,
  type RenderReportPdfResult,
} from "@/lib/reports/render-report-pdf";
import {
  BULK_ZIP_MISSING_FILE,
  bulkZipMissingCount,
  missingReportsText,
  type BulkZipFailure,
  type BulkZipSummary,
} from "@/lib/reports/bulk-zip-summary";

/**
 * RA-8773: builds the ZIP of report PDFs for POST /api/reports/bulk-export-zip.
 *
 * - Each PDF comes from the one renderer, called directly (no HTTP call).
 * - At most BULK_ZIP_CONCURRENCY PDFs are rendered at a time (RA-1317).
 * - A PDF goes into the archive as soon as it is made; the PDFs are not all
 *   held first and zipped after.
 * - The PDFs in one ZIP may total at most MAX_BULK_ZIP_PDF_BYTES. Past that,
 *   no more are rendered and the rest are listed as missing.
 * - Every failure is named in the summary and in MISSING-REPORTS.txt inside
 *   the ZIP. A partial ZIP is never silent.
 */

/** PDFs rendered at the same time for one request. */
export const BULK_ZIP_CONCURRENCY = 2;

/** Total size of the PDFs in one ZIP. One PDF alone may be up to 60 MB. */
export const MAX_BULK_ZIP_PDF_BYTES = 200 * 1024 * 1024; // 200 MB

export interface ZipReportRow {
  id: string;
  reportNumber: string | null;
  clientName: string | null;
}

const mb = (bytes: number) => Math.round(bytes / 1024 / 1024);

const safePart = (s: string) => s.replace(/[^a-zA-Z0-9.-]/g, "_");

/** How the person knows the report: its number and its client. */
function labelOf(report: ZipReportRow): string {
  const number = report.reportNumber?.trim() || "No report number";
  const client = report.clientName?.trim();
  return client ? `${number} (${client})` : number;
}

/**
 * A file name no other entry in this ZIP has. Two reports with the same
 * number and client, or with no number, get _2, _3 and so on. Names are
 * compared without case, because Windows and macOS unpack "A.pdf" and "a.pdf"
 * to one file.
 */
export function uniqueZipEntryName(
  used: Set<string>,
  report: Pick<ZipReportRow, "reportNumber" | "clientName">,
): string {
  const client = safePart(report.clientName?.trim() || "client");
  const number = report.reportNumber?.trim();
  const base = number ? `${safePart(number)}_${client}` : `report_${client}`;
  let name = `${base}.pdf`;
  for (let n = 2; used.has(name.toLowerCase()); n++) {
    name = `${base}_${n}.pdf`;
  }
  used.add(name.toLowerCase());
  return name;
}

export async function buildReportsZip(
  reports: ZipReportRow[],
  opts: {
    /** How many different reports the person asked for. */
    requested: number;
    /** Asked for, but not found within the person's reach. */
    notAvailable: number;
    render: (id: string) => Promise<RenderReportPdfResult>;
    maxTotalBytes?: number;
    concurrency?: number;
  },
): Promise<{ zip: Buffer | null; summary: BulkZipSummary }> {
  const maxTotalBytes = opts.maxTotalBytes ?? MAX_BULK_ZIP_PDF_BYTES;
  const concurrency = Math.max(1, opts.concurrency ?? BULK_ZIP_CONCURRENCY);

  const archive = createZipArchive({ zlib: { level: 9 } });
  const chunks: Buffer[] = [];
  const finished = new Promise<Buffer>((resolve, reject) => {
    archive.on("data", (chunk: Buffer) => chunks.push(chunk));
    archive.on("end", () => resolve(Buffer.concat(chunks)));
    archive.on("error", (err: Error) => reject(err));
  });
  // A writer error can arrive while a PDF is still being drawn. Mark it
  // handled now so it cannot crash the process; it is still thrown to the
  // caller by the await below, and no more PDFs are drawn once it happens.
  let writerError: Error | null = null;
  finished.catch((err: Error) => {
    writerError = err;
  });

  const usedNames = new Set<string>([BULK_ZIP_MISSING_FILE.toLowerCase()]);
  const failed: BulkZipFailure[] = [];
  let included = 0;
  let totalBytes = 0;
  let sizeLimitReached = false;
  const sizeLimitReason = `not included: the PDFs in one ZIP may total ${mb(maxTotalBytes)} MB, and this one would pass that. Download it on its own, or in a smaller selection.`;

  for (let i = 0; i < reports.length; i += concurrency) {
    if (writerError) throw writerError;
    const batch = reports.slice(i, i + concurrency);

    if (sizeLimitReached) {
      for (const report of batch) {
        failed.push({ label: labelOf(report), reason: sizeLimitReason });
      }
      continue;
    }

    const results = await Promise.all(
      batch.map(async (report): Promise<RenderReportPdfResult | null> => {
        try {
          return await opts.render(report.id);
        } catch (error) {
          console.error(
            `[bulk-export-zip] PDF failed for report ${report.id}:`,
            error,
          );
          return null;
        }
      }),
    );

    // In the order of the rows (oldest report first), so the same selection
    // gives the same names.
    batch.forEach((report, index) => {
      const result = results[index];
      const label = labelOf(report);
      if (!result) {
        failed.push({ label, reason: "the PDF could not be generated" });
        return;
      }
      if (!result.ok) {
        failed.push({
          label,
          reason:
            result.reason === "too-large"
              ? `the PDF is larger than ${mb(MAX_REPORT_PDF_BYTES)} MB; reduce the number of embedded photos`
              : "the report no longer exists",
        });
        return;
      }
      if (sizeLimitReached || totalBytes + result.bytes.length > maxTotalBytes) {
        sizeLimitReached = true;
        failed.push({ label, reason: sizeLimitReason });
        return;
      }
      totalBytes += result.bytes.length;
      archive.append(Buffer.from(result.bytes), {
        name: uniqueZipEntryName(usedNames, report),
      });
      included++;
    });
  }

  const summary: BulkZipSummary = {
    requested: opts.requested,
    included,
    failed,
    notAvailable: opts.notAvailable,
  };

  if (included === 0) {
    // Nothing to send. Close the archive so its stream does not stay open.
    void archive.finalize();
    await finished.catch(() => undefined);
    return { zip: null, summary };
  }

  if (bulkZipMissingCount(summary) > 0) {
    archive.append(missingReportsText(summary), { name: BULK_ZIP_MISSING_FILE });
  }

  void archive.finalize();
  return { zip: await finished, summary };
}
