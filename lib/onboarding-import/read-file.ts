/**
 * Turns an uploaded file into a proposal. Spreadsheets are read by rules;
 * PDFs need the business's own AI key (passed in as `ask`). Saves nothing.
 */
import { gridToProposal, parseCsv, readXlsx } from "./spreadsheet";
import { pdfTextToProposal, type AskModel } from "./pdf";
import { readPdfPages } from "./pdf-pages";
import { UnreadableFileError } from "./proposal";
import type { ImportProposal } from "./types";

export const MAX_IMPORT_BYTES = 10 * 1024 * 1024;

export type FileKind = "csv" | "xlsx" | "pdf";

export function fileKindOf(name: string, mime: string): FileKind | null {
  const n = name.toLowerCase();
  // The name first: a computer can label a file with the wrong type.
  if (n.endsWith(".csv")) return "csv";
  if (n.endsWith(".xlsx")) return "xlsx";
  if (n.endsWith(".pdf")) return "pdf";
  if (mime === "text/csv") return "csv";
  if (mime === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet") return "xlsx";
  if (mime === "application/pdf") return "pdf";
  return null;
}

export class NeedsAiKeyError extends Error {
  constructor() {
    super("Reading a PDF needs your AI key. Add it in Settings, AI providers. Spreadsheets don't need one.");
    this.name = "NeedsAiKeyError";
  }
}

export async function readUploadedFile(
  buffer: Buffer,
  fileName: string,
  kind: FileKind,
  ask: AskModel | null,
): Promise<ImportProposal> {
  if (kind === "csv") {
    const csv = buffer.toString("utf8");
    const proposal = gridToProposal([{ sheet: "CSV", rows: parseCsv(csv) }], fileName, "csv");
    // Not saved as UTF-8: the lost letters now read as a replacement character.
    if (csv.includes("\uFFFD")) {
      proposal.unread.push('Some characters in the file couldn\'t be read. Check the wording, or save it as "CSV UTF-8" and upload it again.');
    }
    return proposal;
  }
  if (kind === "xlsx") {
    const grid = await readXlsx(buffer).catch((cause: unknown) => {
      throw new UnreadableFileError("That spreadsheet couldn't be opened. Check that it isn't damaged or password-protected.", { cause });
    });
    return gridToProposal(grid, fileName, "xlsx");
  }
  if (!ask) throw new NeedsAiKeyError();
  // pdf.ts tells pages apart by form feeds.
  const pages = await readPdfPages(buffer);
  return pdfTextToProposal(pages.join("\f"), fileName, ask);
}

export { sourceRefOf } from "./types";
export { UnreadableFileError };
