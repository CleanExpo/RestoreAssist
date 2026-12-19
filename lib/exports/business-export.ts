/**
 * Whole-business export (gap 8, 17 Dec 2026).
 *
 * Writes every record the business owns into a ZIP, one JSON-lines file per
 * kind of record, plus the photo files. It is paged by id, so there is no
 * record cap: the per-user export (app/api/user/export) stops at 1,000 reports
 * and has no invoices, payments or photos.
 *
 * Scope: the four root kinds (clients, reports, inspections, invoices) are
 * read through the caller's tenancy filter (resolveTotalsReach, the same rule
 * the owner's dashboard totals use, so it never spans businesses). Every child
 * kind is read only by the ids of roots already read through that filter, so
 * a child can never come from another business.
 *
 * What is left out of every row: fields whose name marks a secret (tokens,
 * secrets, password hashes, signing keys). A portal or signing link token is a
 * credential, not business data.
 *
 * Photos: fetched only from known storage hosts over https, one at a time,
 * with a size and time limit. A photo that cannot be fetched is listed in
 * MISSING-PHOTOS.txt, so a partial archive is never silent.
 */

export const EXPORT_PAGE_SIZE = 500;
export const PHOTO_MAX_BYTES = 25 * 1024 * 1024;
export const PHOTO_TIMEOUT_MS = 20_000;

const SECRET_FIELD = /token|secret|password|passwordhash|hash$|signingkey|apikey|accesskey|refresh/i;

/** Drops secret-named fields and turns dates into ISO strings. */
export function sanitiseRow(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (SECRET_FIELD.test(k)) continue;
    out[k] = v instanceof Date ? v.toISOString() : typeof v === "bigint" ? v.toString() : v;
  }
  return out;
}

type Row = Record<string, unknown> & { id: string };

/** The slice of a Prisma model delegate this export uses. */
export interface PagedDelegate {
  findMany(args: {
    where: object;
    orderBy: { id: "asc" };
    take: number;
    cursor?: { id: string };
    skip?: number;
  }): Promise<Row[]>;
}

export interface BusinessExportDb {
  client: PagedDelegate;
  report: PagedDelegate;
  inspection: PagedDelegate;
  invoice: PagedDelegate;
  estimate: PagedDelegate;
  invoiceLineItem: PagedDelegate;
  invoicePayment: PagedDelegate;
  creditNote: PagedDelegate;
  jobAppointment: PagedDelegate;
  moistureReading: PagedDelegate;
  inspectionPhoto: PagedDelegate;
}

export interface ExportSink {
  /** Appends one line to the named JSON-lines file. */
  line(file: string, row: Record<string, unknown>): void;
  /** Adds a binary file to the archive. */
  file(name: string, data: Buffer): void;
}

export interface ExportCounts {
  [file: string]: number;
}

/** Every row of `delegate` matching `where`, a page at a time. */
export async function* pages(
  delegate: PagedDelegate,
  where: object,
  pageSize = EXPORT_PAGE_SIZE,
): AsyncGenerator<Row[]> {
  let cursor: string | undefined;
  for (;;) {
    const page = await delegate.findMany({
      where,
      orderBy: { id: "asc" },
      take: pageSize,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    if (page.length === 0) return;
    yield page;
    if (page.length < pageSize) return;
    cursor = page[page.length - 1].id;
  }
}

async function dumpChildren(
  db: BusinessExportDb,
  kinds: Array<[keyof BusinessExportDb, string, string]>,
  parentIds: string[],
  sink: ExportSink,
  counts: ExportCounts,
  onRow?: (kind: string, row: Row) => Promise<void>,
): Promise<void> {
  if (parentIds.length === 0) return;
  for (const [kind, foreignKey, file] of kinds) {
    for await (const page of pages(db[kind], { [foreignKey]: { in: parentIds } })) {
      for (const row of page) {
        sink.line(file, sanitiseRow(row));
        counts[file] = (counts[file] ?? 0) + 1;
        if (onRow) await onRow(kind, row);
      }
    }
  }
}

export interface BusinessExportOptions {
  /** The caller's tenancy filter for root records. Required: never `{}`. */
  reach: object;
  includePhotos: boolean;
  fetchPhoto?: (url: string) => Promise<Buffer | null>;
}

/**
 * Writes the whole business into `sink`. Returns the row count per file and
 * the photos that could not be fetched.
 */
export async function writeBusinessExport(
  db: BusinessExportDb,
  sink: ExportSink,
  opts: BusinessExportOptions,
): Promise<{ counts: ExportCounts; missingPhotos: string[] }> {
  if (!opts.reach || Object.keys(opts.reach).length === 0) {
    // An empty filter matches every business on the platform.
    throw new Error("business export: an empty tenancy filter is refused");
  }
  const counts: ExportCounts = {};
  const missingPhotos: string[] = [];
  const roots: Array<[keyof BusinessExportDb, string]> = [
    ["client", "clients.jsonl"],
    ["report", "reports.jsonl"],
    ["inspection", "inspections.jsonl"],
    ["invoice", "invoices.jsonl"],
  ];

  for (const [kind, file] of roots) {
    for await (const page of pages(db[kind], opts.reach)) {
      for (const row of page) {
        sink.line(file, sanitiseRow(row));
        counts[file] = (counts[file] ?? 0) + 1;
      }
      const ids = page.map((r) => r.id);
      if (kind === "report") {
        await dumpChildren(db, [["estimate", "reportId", "estimates.jsonl"]], ids, sink, counts);
      } else if (kind === "invoice") {
        await dumpChildren(
          db,
          [
            ["invoiceLineItem", "invoiceId", "invoice-line-items.jsonl"],
            ["invoicePayment", "invoiceId", "invoice-payments.jsonl"],
            ["creditNote", "invoiceId", "credit-notes.jsonl"],
          ],
          ids,
          sink,
          counts,
        );
      } else if (kind === "inspection") {
        await dumpChildren(
          db,
          [
            ["jobAppointment", "inspectionId", "job-appointments.jsonl"],
            ["moistureReading", "inspectionId", "moisture-readings.jsonl"],
            ["inspectionPhoto", "inspectionId", "inspection-photos.jsonl"],
          ],
          ids,
          sink,
          counts,
          async (childKind, row) => {
            if (childKind !== "inspectionPhoto" || !opts.includePhotos) return;
            const url = typeof row.url === "string" ? row.url : "";
            const name = `photos/${String(row.inspectionId)}/${row.id}${extensionOf(url)}`;
            const data = opts.fetchPhoto ? await opts.fetchPhoto(url) : null;
            if (data) {
              sink.file(name, data);
              counts["photo files"] = (counts["photo files"] ?? 0) + 1;
            } else {
              missingPhotos.push(`${row.id} (${redactUrl(url)})`);
            }
          },
        );
      }
    }
  }
  return { counts, missingPhotos };
}

function extensionOf(url: string): string {
  const m = /\.(jpe?g|png|webp|heic|avif|gif)(?:$|\?)/i.exec(url);
  return m ? `.${m[1].toLowerCase()}` : ".jpg";
}

/** A URL for the missing-photo list: host and path only. */
function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.host}${u.pathname}`;
  } catch {
    return "unreadable url";
  }
}

/** Photo hosts the export may fetch from: Cloudinary and the app's own storage. */
export function isAllowedPhotoUrl(url: string, extraHosts: string[] = []): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== "https:") return false;
  const host = u.hostname.toLowerCase();
  return (
    host === "res.cloudinary.com" ||
    host.endsWith(".supabase.co") ||
    extraHosts.map((h) => h.toLowerCase()).includes(host)
  );
}

/** Fetches one photo within the host, size and time limits, or returns null. */
export async function fetchPhotoWithinLimits(
  url: string,
  {
    extraHosts = [],
    send = fetch,
  }: { extraHosts?: string[]; send?: typeof fetch } = {},
): Promise<Buffer | null> {
  if (!isAllowedPhotoUrl(url, extraHosts)) return null;
  try {
    const res = await send(url, {
      redirect: "error",
      signal: AbortSignal.timeout(PHOTO_TIMEOUT_MS),
    });
    if (!res.ok || !res.body) return null;
    const declared = Number(res.headers.get("content-length") ?? "0");
    if (declared > PHOTO_MAX_BYTES) {
      await res.body.cancel().catch(() => {});
      return null;
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > PHOTO_MAX_BYTES) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks.map((c) => Buffer.from(c)));
  } catch {
    return null;
  }
}

export function exportReadme(counts: ExportCounts, missing: number, at: Date): string {
  const lines = Object.entries(counts).map(([f, n]) => `- ${f}: ${n}`);
  return [
    "RestoreAssist business export",
    `Made: ${at.toISOString()}`,
    "",
    "Each .jsonl file holds one record per line, in JSON. Photo files are in photos/<inspection id>/.",
    "Link tokens and other secrets are left out of every record.",
    "",
    "Contents:",
    ...lines,
    missing > 0 ? `\n${missing} photo(s) could not be fetched; see MISSING-PHOTOS.txt.` : "",
  ].join("\n");
}
