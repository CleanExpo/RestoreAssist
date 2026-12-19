/**
 * Reads a schedule of rates from a spreadsheet (CSV or XLSX) by rules, not AI.
 *
 * The header row is found by matching common column names ("Item code",
 * "Description", "UOM", "Rate ex GST"...). Every proposed row records its
 * sheet and row number. A price that isn't a clean number is proposed as
 * null with a warning: it is never guessed.
 */
import ExcelJS from "exceljs";
import { readAmount } from "./money";
import { finishProposal, UnreadableFileError } from "./proposal";
import type {
  ImportProposal,
  ProposedGstTreatment,
  ProposedRateRow,
} from "./types";

export { readAmount };

type Grid = { sheet: string; rows: string[][] }[];

const HEADER_SYNONYMS: Record<
  "code" | "description" | "unit" | "amount" | "gst" | "category",
  RegExp
> = {
  code: /^(item\s*)?(code|item\s*no\.?|line\s*code|sku|ref(erence)?|item\s*#)$/i,
  description: /^(description|item|details|service|task|line\s*item|item\s*description|name)$/i,
  unit: /^(unit|uom|units?\s*of\s*measure|per)$/i,
  amount: /^(rate|price|unit\s*(price|rate|cost)|amount|cost|charge|sell(\s*price)?)(\s*\(?(ex(cl(uding|usive)?)?|inc(l(uding|usive)?)?)\.?\s*(of\s*)?gst\)?)?(\s*\(?\$\)?)?$/i,
  gst: /^(gst|tax|gst\s*(code|treatment|applies)|tax\s*code)$/i,
  category: /^(category|group|section|trade|type)$/i,
};

/**
 * Minimal RFC 4180 CSV reader: quoted fields, escaped quotes, CRLF. A quotation
 * mark opens a quoted field only at its start, so 2" hose is just text. One that
 * never closes would swallow the rest of the file, so the file is refused.
 */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  const src = text.replace(/^\uFEFF/, "");
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"' && field === "") quoted = true;
    else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && src[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += ch;
  }
  if (quoted) {
    throw new UnreadableFileError(
      "That CSV has a quotation mark that never closes, so we can't tell where its lines end. Save it again from your spreadsheet and upload that.",
    );
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/**
 * A cell as its owner sees it. Excel keeps 10% as 0.1, and EUR 40 as 40, so the
 * format is written out and the price reader can refuse it.
 */
function cellText(value: ExcelJS.CellValue, format = ""): string {
  if (typeof value === "number") {
    if (format.includes("%")) return `${Number((value * 100).toFixed(6))}%`;
    // Whatever else the format shows beside the number, such as "AUD". A plain "$" is ours.
    const shown = format
      .replace(/\[\$([^\]-]*)(-[^\]]*)?\]/g, "$1")
      .replace(/\[[^\]]*\]|[_*].|General/gi, "")
      .match(/[^\s$\d.,#?;()"'\\/+-]+/g);
    return shown ? `${value} ${shown.join(" ")}` : String(value);
  }
  if (value === null || value === undefined) return "";
  if (typeof value === "object") {
    if ("error" in value) return String(value.error);
    if ("formula" in value || "sharedFormula" in value) {
      return value.result === undefined ? "formula with no saved result" : cellText(value.result as ExcelJS.CellValue, format);
    }
    if ("richText" in value) return value.richText.map((r) => r.text).join("");
    if ("text" in value) return String(value.text);
    if (value instanceof Date) return value.toISOString().slice(0, 10);
    return "";
  }
  return String(value);
}

export async function readXlsx(buffer: Buffer): Promise<Grid> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer as unknown as ArrayBuffer);
  const grid: Grid = [];
  wb.eachSheet((ws) => {
    const rows: string[][] = [];
    ws.eachRow({ includeEmpty: true }, (r, rowNumber) => {
      const values: string[] = [];
      for (let c = 1; c <= ws.columnCount; c++) {
        const cell = r.getCell(c);
        values.push(cellText(cell.value, cell.numFmt));
      }
      rows[rowNumber - 1] = values;
    });
    for (let i = 0; i < rows.length; i++) rows[i] = rows[i] ?? [];
    grid.push({ sheet: ws.name, rows });
  });
  return grid;
}

type Columns = Partial<Record<keyof typeof HEADER_SYNONYMS, number>> & {
  amountHeader?: string;
};

/** Finds the header row: the first row (of the first 30) naming a description and a price. */
export function detectColumns(rows: string[][]): { headerRow: number; cols: Columns } | null {
  for (let r = 0; r < Math.min(rows.length, 30); r++) {
    const cols: Columns = {};
    rows[r].forEach((raw, c) => {
      const h = raw.trim();
      for (const key of Object.keys(HEADER_SYNONYMS) as (keyof typeof HEADER_SYNONYMS)[]) {
        if (cols[key] === undefined && HEADER_SYNONYMS[key].test(h)) {
          cols[key] = c;
          if (key === "amount") cols.amountHeader = h;
        }
      }
    });
    // "Item | Description": the item column holds numbers, not the wording.
    const named = rows[r].findIndex((h) => /^(item\s*)?description$/i.test(h.trim()));
    if (named >= 0 && cols.description !== undefined && cols.description !== named) {
      cols.code ??= cols.description;
      cols.description = named;
    }
    if (cols.description !== undefined && cols.amount !== undefined) return { headerRow: r, cols };
  }
  return null;
}

/**
 * What a piece of text says about GST, from a closed list of wordings. Anything
 * else is undecided. Matching fragments instead read "Exempt" as "ex GST" and
 * "GST on Income" as "inc GST" (RA-9215).
 */
function gstWording(text: string): Exclude<ProposedGstTreatment, "unknown"> | null {
  const t = text.toLowerCase().replace(/[().]/g, " ").replace(/\s+/g, " ").trim();
  if (/^(0|0%|nil|(gst |tax )?(free|exempt)|no gst|fre)$/.test(t)) return "gst_free";
  if (/^(gst )?inc(l|luded|luding|lusive)?( of)?( ?gst)?$/.test(t)) return "inclusive";
  if (/^((gst )?ex(cl|cluded|cluding|clusive)?( of)?( ?gst)?|(plus|\+) ?gst)$/.test(t)) return "exclusive";
  return null;
}

/**
 * "Yes" or "10%" says a line is taxed, not whether its price includes the tax, and
 * "No" could mean either, so the price heading decides.
 */
function readGst(cell: string | undefined, amountHeader: string | undefined): ProposedGstTreatment {
  const wording = /\b(ex|inc)[a-z]*\.?\s*(of\s*)?gst\b/i.exec(amountHeader ?? "");
  const fromHeader = wording ? gstWording(wording[0]) : null;
  const fromCell = gstWording(cell ?? "");
  if (fromCell && fromCell !== "gst_free" && fromHeader && fromCell !== fromHeader) return "unknown";
  return fromCell ?? fromHeader ?? "unknown";
}

const lastFilled = (row: string[]) => row.findLastIndex((v) => (v ?? "").trim() !== "");

/** "After hours rate", or "column E" when the column has no heading. */
function columnName(header: string[], c: number): string {
  const letters = (n: number): string =>
    (n < 26 ? "" : letters(Math.floor(n / 26) - 1)) + String.fromCharCode(65 + (n % 26));
  return (header[c] ?? "").trim() || `column ${letters(c)}`;
}

export function gridToProposal(
  grid: Grid,
  fileName: string,
  fileKind: "csv" | "xlsx",
): ImportProposal {
  const out: ProposedRateRow[] = [];
  const unread: string[] = [];
  let skipped = 0;
  for (const { sheet, rows } of grid) {
    const found = detectColumns(rows);
    if (!found) {
      if (rows.some((r) => r.some((v) => (v ?? "").trim()))) {
        unread.push(`"${sheet}" has no description and price columns we recognise, so nothing was read from it.`);
      }
      continue;
    }
    const { headerRow, cols } = found;
    let section = "Uncategorised";
    const totals: number[] = [];
    skipped += rows.slice(0, headerRow).filter((line) => line.some((v) => (v ?? "").trim())).length;
    // Columns that hold something on a line of two or more cells, and aren't read.
    const read = new Set<unknown>(Object.values(cols));
    const unused = new Set<number>();
    for (const line of rows.slice(headerRow + 1)) {
      const filledIn = line.flatMap((v, c) => ((v ?? "").trim() ? [c] : []));
      if (filledIn.length < 2) continue;
      for (const c of filledIn) if (!read.has(c)) unused.add(c);
    }
    if (unused.size) {
      const names = Array.from(unused).sort((a, b) => a - b).map((c) => columnName(rows[headerRow], c));
      unread.push(`"${sheet}": we didn't read ${names.join(", ")}. Check there for other prices.`);
    }
    for (let r = headerRow + 1; r < rows.length; r++) {
      const row = rows[r];
      const description = (row[cols.description!] ?? "").trim();
      const rawAmount = (row[cols.amount!] ?? "").trim();
      const filled = row.map((v) => (v ?? "").trim()).filter((v) => v !== "");
      // A line with one filled cell and no price is a section heading,
      // whichever column it sits in.
      if (!rawAmount && filled.length === 1) {
        section = filled[0];
        skipped++;
        continue;
      }
      if (filled.length === 0 || (!description && !rawAmount)) {
        skipped++;
        continue;
      }
      const unit = cols.unit !== undefined ? (row[cols.unit] ?? "").trim() : "";
      // A total has no unit. "Total loss clean, each, 500" is a price.
      if (!unit && filled.some((v) => /^(sub)?total\b/i.test(v))) {
        totals.push(r + 1);
        continue;
      }
      const warnings: string[] = [];
      // A comma inside an unquoted CSV cell moves every later cell along: "1,234.50" arrives as 1.
      const shifted = fileKind === "csv" && lastFilled(row) > lastFilled(rows[headerRow]);
      const amount = rawAmount && !shifted ? readAmount(rawAmount) : null;
      if (shifted) warnings.push("This row has more columns than the headings, so we can't be sure which is the price");
      else if (amount === null) warnings.push(rawAmount ? `We can't be sure what price "${rawAmount}" is, so none is proposed` : "No price in the file");
      if (!unit) warnings.push("No unit in the file");
      const gst = readGst(cols.gst !== undefined ? row[cols.gst] : undefined, cols.amountHeader);
      if (gst === "unknown") warnings.push("The file doesn't say whether this price includes GST");
      const category =
        cols.category !== undefined && (row[cols.category] ?? "").trim()
          ? row[cols.category].trim()
          : section;
      out.push({
        code: cols.code !== undefined ? (row[cols.code] ?? "").trim() || null : null,
        description: description || "(no description)",
        unit,
        amount,
        gst,
        category,
        source: { kind: "sheet", sheet, row: r + 1 },
        warnings,
      });
    }
    if (totals.length) {
      const more = totals.length > 10 ? ` and ${totals.length - 10} more` : "";
      unread.push(`Lines taken for totals and left out: ${totals.slice(0, 10).map((n) => `${sheet}!${n}`).join(", ")}${more}.`);
    }
  }
  return finishProposal({ fileName, fileKind, rows: out, requirements: [], skippedRows: skipped, unread, usedAi: false });
}
