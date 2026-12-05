import { crc32 } from "node:zlib";
import { afterEach, describe, it, expect, vi } from "vitest";
import { PDFDocument, PngEmbedder } from "pdf-lib";
import {
  SIGNATURE_DATA_MAX_CHARS,
  SIGNATORY_NAME_MAX_CHARS,
  decodeSignatureForPdf,
  typedSignatureDataUrl,
  validateSignatoryName,
  validateSignatureData,
} from "../signature-format";
import { DRAWN_SIGNATURE_PNG, PNG_HEADER_ONLY } from "./fixtures";

const PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const PNG_URL = `data:image/png;base64,${PNG_B64}`;

afterEach(() => {
  vi.restoreAllMocks();
});

describe("signature-format (RA-8604)", () => {
  it("round-trips a typed signature: writer output passes the gate and decodes to the name", async () => {
    const url = typedSignatureDataUrl("  Jane Homeowner ");
    expect(await validateSignatureData(url)).toMatchObject({ ok: true, kind: "typed" });
    expect(decodeSignatureForPdf(url)).toEqual({
      ok: true,
      kind: "typed",
      name: "Jane Homeowner",
    });
  });

  it("strips markup characters from a typed name and falls back when empty", () => {
    const d = decodeSignatureForPdf(typedSignatureDataUrl(`<b>O'Neil & "Co"</b>`));
    expect(d).toEqual({ ok: true, kind: "typed", name: "bONeil  Co/b" });
    expect(decodeSignatureForPdf(typedSignatureDataUrl("<>"))).toMatchObject({
      name: "Signed",
    });
  });

  it("accepts a base64 PNG data URL and returns PNG bytes", async () => {
    const d = await validateSignatureData(PNG_URL);
    expect(d.ok && d.kind === "png" && d.bytes[1]).toBe(0x50);
  });

  it.each([
    ["empty", ""],
    ["not a string", 42],
    ["null", null],
    ["arbitrary text", "hello"],
    ["loose svg shape", "data:image/svg+xml;utf8,x"],
    ["foreign svg", `data:image/svg+xml;utf8,${encodeURIComponent("<svg onload=alert(1)></svg>")}`],
    ["base64 svg", "data:image/svg+xml;base64,PHN2Zy8+"],
    ["jpeg", "data:image/jpeg;base64,/9j/4AAQ"],
    ["png prefix, not base64", "data:image/png;base64,***"],
    ["png prefix, not a png", "data:image/png;base64,aGVsbG8gd29ybGQ="],
    ["bare base64 on write", PNG_B64],
    ["oversize", "data:image/png;base64," + "A".repeat(SIGNATURE_DATA_MAX_CHARS)],
  ])("gate rejects %s", async (_label, value) => {
    expect((await validateSignatureData(value)).ok).toBe(false);
  });

  // Codex round 1 (RA-8604): a PNG header alone, or a PNG whose image data is
  // missing, passed the gate and then could not be drawn on the signed PDF.
  // The gate must accept a PNG only when the PDF maker's embedder can read it.
  it.each([
    ["png header only", "data:image/png;base64,iVBORw0KGgo="],
    ["png header and IHDR, no image data", "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJ"],
    ["png with corrupt image data", "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4AAAAAAAAAAAAAAAAAAAAAAAAAABJRU5ErkJggg=="],
  ])("gate rejects an undrawable %s", async (_label, value) => {
    expect((await validateSignatureData(value)).ok).toBe(false);
  });

  it("every PNG the gate accepts can be embedded in a PDF", async () => {
    const d = await validateSignatureData(PNG_URL);
    expect(d.ok && d.kind).toBe("png");
    const doc = await PDFDocument.create();
    await expect(doc.embedPng(d.ok && d.kind === "png" ? d.bytes : new Uint8Array())).resolves.toBeDefined();
  });

  it("reader tolerates a legacy bare-base64 PNG row", () => {
    expect(decodeSignatureForPdf(PNG_B64)).toMatchObject({ ok: true, kind: "png" });
  });

  it("the shared route-test fixtures behave as named", async () => {
    const drawn = await validateSignatureData(DRAWN_SIGNATURE_PNG);
    expect(drawn.ok && drawn.kind).toBe("png");
    const doc = await PDFDocument.create();
    await expect(
      doc.embedPng(drawn.ok && drawn.kind === "png" ? drawn.bytes : new Uint8Array()),
    ).resolves.toBeDefined();
    expect((await validateSignatureData(PNG_HEADER_ONLY)).ok).toBe(false);
  });

  // Review finding (RA-8604): the size cap limits the encoded text, not the
  // decoded image. A small PNG declaring huge dimensions must be refused from
  // its header, before anything decodes it, because the public route runs this
  // check before the signing token is looked up.
  it("refuses a PNG that declares oversize dimensions, without decoding it", async () => {
    const bytes = Buffer.from(PNG_B64, "base64");
    // IHDR data starts at byte 16: width (4 bytes BE), height (4 bytes BE).
    bytes.writeUInt32BE(100_000, 16);
    bytes.writeUInt32BE(100_000, 20);
    // Recompute the IHDR CRC over chunk type + data (bytes 12..28).
    bytes.writeUInt32BE(crc32(bytes.subarray(12, 29)), 29);
    // Stubbed so a regression fails here instead of allocating the image.
    const embed = vi.spyOn(PngEmbedder, "for").mockResolvedValue({} as never);
    const r = await validateSignatureData(`data:image/png;base64,${bytes.toString("base64")}`);
    expect(r.ok).toBe(false);
    expect(embed).not.toHaveBeenCalled();

  });

  it("still accepts a drawing-pad sized PNG header", async () => {
    // 3x device pixel ratio on a 800x300 pad: 2400x900.
    const bytes = Buffer.from(PNG_B64, "base64");
    bytes.writeUInt32BE(2400, 16);
    bytes.writeUInt32BE(900, 20);
    bytes.writeUInt32BE(crc32(bytes.subarray(12, 29)), 29);
    const embed = vi.spyOn(PngEmbedder, "for").mockResolvedValue({} as never);
    const r = await validateSignatureData(`data:image/png;base64,${bytes.toString("base64")}`);
    expect(r.ok).toBe(true);
    expect(embed).toHaveBeenCalledTimes(1);

  });

  // Review finding (RA-8604): the write-side size cap also blocked the PDF
  // reader, so an older stored drawing above the cap stopped rendering.
  it("reader accepts a stored PNG above the write size cap; the gate refuses it", async () => {
    const big = Buffer.concat([
      Buffer.from(PNG_B64, "base64"),
      Buffer.alloc(SIGNATURE_DATA_MAX_CHARS),
    ]).toString("base64");
    expect(big.length).toBeGreaterThan(SIGNATURE_DATA_MAX_CHARS);
    expect(decodeSignatureForPdf(big)).toMatchObject({ ok: true, kind: "png" });
    expect(decodeSignatureForPdf(`data:image/png;base64,${big}`)).toMatchObject({
      ok: true,
      kind: "png",
    });
    expect((await validateSignatureData(`data:image/png;base64,${big}`)).ok).toBe(false);
  });

  it("validates the optional signatory name", () => {
    expect(validateSignatoryName(undefined)).toEqual({ ok: true, name: undefined });
    expect(validateSignatoryName("  ")).toEqual({ ok: true, name: undefined });
    expect(validateSignatoryName(" Jane ")).toEqual({ ok: true, name: "Jane" });
    expect(validateSignatoryName({}).ok).toBe(false);
    expect(validateSignatoryName("a\nb").ok).toBe(false);
    expect(validateSignatoryName("x".repeat(SIGNATORY_NAME_MAX_CHARS + 1)).ok).toBe(false);
  });
});
