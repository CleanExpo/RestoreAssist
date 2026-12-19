/**
 * Text of a PDF, one string per page.
 *
 * RA-9215: this reads with pdf.js itself, not `extractTextFromPDF` in
 * lib/file-extraction.ts. That helper calls pdf-parse in a way version 2
 * refuses, so it fails on every file, and the build leaves out files pdf-parse
 * needs on the server.
 *
 * pdf.js finds its worker by a path worked out at run time, which a build can't
 * see. Importing the worker here packs it and registers it for pdf.js.
 */
import "pdfjs-dist/legacy/build/pdf.worker.mjs";
import { getDocument, VerbosityLevel } from "pdfjs-dist/legacy/build/pdf.mjs";

/** The file opened, or failed to open, with nothing in it we can read. */
export class UnreadableFileError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "UnreadableFileError";
  }
}

export async function readPdfPages(buffer: Buffer): Promise<string[]> {
  const pages: string[] = [];
  // Copied: pdf.js takes ownership of the bytes it is given.
  const task = getDocument({ data: new Uint8Array(buffer), verbosity: VerbosityLevel.ERRORS });
  try {
    const doc = await task.promise;
    for (let n = 1; n <= doc.numPages; n++) {
      const { items } = await (await doc.getPage(n)).getTextContent();
      pages.push(items.map((i) => ("str" in i ? i.str + (i.hasEOL ? "\n" : "") : "")).join(""));
    }
  } catch (cause) {
    throw new UnreadableFileError(
      "That PDF couldn't be opened. Check that it isn't damaged or password-protected, or upload a spreadsheet instead.",
      { cause },
    );
  } finally {
    // Frees memory only. The text is already read, so a failure here is harmless.
    await task.destroy().catch(() => undefined);
  }
  if (!pages.some((p) => p.trim())) {
    throw new UnreadableFileError(
      "That PDF has no readable text. It may be a scan. Upload a text PDF or a spreadsheet instead.",
    );
  }
  return pages;
}
