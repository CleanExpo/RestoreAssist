import zlib from "node:zlib";

const WIN_ANSI = new TextDecoder("windows-1252");

/**
 * Every string a pdf-lib document draws, read back from the PDF's own content
 * streams (standard fonts write each drawText call as a hex string + `Tj`).
 * One string per line, in drawing order.
 */
export function pdfDrawnStrings(bytes: Uint8Array | ArrayBuffer): string[] {
  const raw = Buffer.from(bytes as ArrayBuffer).toString("latin1");
  const out: string[] = [];
  // Take each stream by its declared /Length. Cutting at the word "endstream"
  // loses a stream whose compressed bytes happen to end in a line break.
  const streams = /\/Length (\d+)[\s\S]{0,200}?>>\s*stream\r?\n/g;
  let match: RegExpExecArray | null;
  while ((match = streams.exec(raw))) {
    const data = raw.slice(
      streams.lastIndex,
      streams.lastIndex + Number(match[1]),
    );
    let content: string;
    try {
      content = zlib
        .inflateSync(Buffer.from(data, "latin1"))
        .toString("latin1");
    } catch {
      continue;
    }
    for (const text of content.matchAll(/<([0-9A-Fa-f]*)> Tj/g)) {
      // The standard fonts are WinAnsi (Windows-1252), not Latin-1.
      out.push(WIN_ANSI.decode(Buffer.from(text[1], "hex")));
    }
  }
  return out;
}

/** The drawn text as one string, wrapped lines joined by a single space. */
export function pdfDrawnText(bytes: Uint8Array | ArrayBuffer): string {
  return pdfDrawnStrings(bytes).join(" ").replace(/\s+/g, " ");
}
