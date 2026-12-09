// @vitest-environment node
/**
 * RA-8775: the one cleaner for text drawn with a standard PDF font.
 */
import { describe, expect, it } from "vitest";
import { PDFDocument, StandardFonts } from "pdf-lib";
import {
  PDF_UNKNOWN_CHARACTER,
  isPdfDrawable,
  pdfSafeLine,
  pdfSafeText,
} from "../pdf-safe-text";

async function fonts() {
  const doc = await PDFDocument.create();
  return [
    await doc.embedFont(StandardFonts.Helvetica),
    await doc.embedFont(StandardFonts.HelveticaBold),
  ];
}

describe("pdfSafeText", () => {
  it("control: the font really does refuse a warning sign", async () => {
    const [font] = await fonts();
    expect(() => font.widthOfTextAtSize("\u26A0 Amber", 10)).toThrow();
  });

  it("every character it calls drawable is drawable by both fonts", async () => {
    const drawable: string[] = [];
    for (let cp = 0; cp <= 0xffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const ch = String.fromCharCode(cp);
      if (isPdfDrawable(ch)) drawable.push(ch);
    }
    // 95 ASCII + 95 Latin-1 (A1 to FF) + 27 Windows-1252 extras.
    expect(drawable.length).toBe(217);
    for (const font of await fonts()) {
      for (const ch of drawable) {
        expect(() => font.widthOfTextAtSize(ch, 10), JSON.stringify(ch)).not.toThrow();
      }
    }
  });

  it("no character in the Basic Multilingual Plane makes the font throw after cleaning", async () => {
    const [font, bold] = await fonts();
    let all = "";
    for (let cp = 0; cp <= 0xffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      all += String.fromCharCode(cp);
    }
    const cleaned = pdfSafeLine(all + " \u{1F6A7} \u{1F468}\u200D\u{1F527}");
    expect(() => font.widthOfTextAtSize(cleaned, 10)).not.toThrow();
    expect(() => bold.widthOfTextAtSize(cleaned, 10)).not.toThrow();
  });

  it("keeps the meaning of comparison operators", () => {
    expect(pdfSafeText("Indoor \u2264 500 spores")).toBe("Indoor <= 500 spores");
    expect(pdfSafeText("Humidity \u2265 60 percent")).toBe("Humidity >= 60 percent");
    expect(pdfSafeText("a \u2260 b, c \u2248 d")).toBe("a != b, c ~ d");
  });

  it("spells known signs", () => {
    expect(pdfSafeText("\u26A0\uFE0F Amber Warning: Occupied")).toBe(
      "[!] Amber Warning: Occupied",
    );
    expect(pdfSafeText("Step 1 \u2192 Step 2")).toBe("Step 1 -> Step 2");
    expect(pdfSafeText("\u2713 done \u2717 not done")).toBe("[X] done [ ] not done");
    expect(pdfSafeText("5\u00A0m\u2212\u20092")).toBe("5 m- 2");
  });

  it("prints an accented letter outside the font as its base letter", () => {
    expect(pdfSafeText("Client: Nguy\u1EC5n V\u0103n A")).toBe("Client: Nguyen Van A");
    expect(pdfSafeText("\u0110\u1ED7 \u0141\u00F3d\u017A")).toBe("Do L\u00F3dz");
    // The same name typed as letter + separate accents.
    expect(pdfSafeText("Nguye\u0302\u0303n")).toBe("Nguyen");
    // An accent on a letter that has no single accented form: the letter stays.
    expect(pdfSafeText("ax\u0302b")).toBe("axb");
  });

  it("keeps accented letters the font does have", () => {
    expect(pdfSafeText("Caf\u00E9 \u2014 Z\u00FCrich \u2022 25 \u00B0C, 12 m\u00B2")).toBe(
      "Caf\u00E9 \u2014 Z\u00FCrich \u2022 25 \u00B0C, 12 m\u00B2",
    );
  });

  it("prints a visible placeholder for an unknown character and never drops it", () => {
    expect(pdfSafeText("Room \u4E2D\u6587 A")).toBe(
      `Room ${PDF_UNKNOWN_CHARACTER}${PDF_UNKNOWN_CHARACTER} A`,
    );
    expect(pdfSafeText("Site \u{1F6A7} closed")).toBe(
      `Site ${PDF_UNKNOWN_CHARACTER} closed`,
    );
  });

  it("keeps line breaks, and pdfSafeLine folds them", () => {
    expect(pdfSafeText("one\r\ntwo\rthree\tx")).toBe("one\ntwo\nthree    x");
    expect(pdfSafeLine("12 Smith St\nBrisbane \u2192 QLD")).toBe(
      "12 Smith St Brisbane -> QLD",
    );
  });

  it("answers an empty string for nothing", () => {
    expect(pdfSafeText(null)).toBe("");
    expect(pdfSafeText(undefined)).toBe("");
    expect(pdfSafeLine(42)).toBe("42");
  });
});
