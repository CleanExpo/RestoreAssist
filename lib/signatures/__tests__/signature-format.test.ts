import { describe, it, expect } from "vitest";
import { PDFDocument } from "pdf-lib";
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

  it("validates the optional signatory name", () => {
    expect(validateSignatoryName(undefined)).toEqual({ ok: true, name: undefined });
    expect(validateSignatoryName("  ")).toEqual({ ok: true, name: undefined });
    expect(validateSignatoryName(" Jane ")).toEqual({ ok: true, name: "Jane" });
    expect(validateSignatoryName({}).ok).toBe(false);
    expect(validateSignatoryName("a\nb").ok).toBe(false);
    expect(validateSignatoryName("x".repeat(SIGNATORY_NAME_MAX_CHARS + 1)).ok).toBe(false);
  });
});
