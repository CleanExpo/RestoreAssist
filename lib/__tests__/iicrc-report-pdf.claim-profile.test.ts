/**
 * RA-8899 spec §23.4, §24.5a and §24.6: the main PDF prints the claim
 * profile's own title and classification. A Trauma / Biohazard report must not
 * print the water damage title, the water classification section or an S500
 * standard; a Water report keeps all of them.
 */
import { PDFParse } from "pdf-parse";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { generateIICRCReportPDF } from "../generate-iicrc-report-pdf";
import {
  customerStandardCite,
  customerStandardDesignation,
  standardCite,
  standardDesignation,
} from "../nir-standards-mapping";

async function pdfText(bytes: Uint8Array): Promise<string> {
  const parser = new PDFParse({ data: bytes });
  return (await parser.getText()).text;
}

// The PDF font drops the em dash, so match the words either side of it.
const WATER_TITLE = /Water Damage\W+Restorative Drying/;
const WATER_SECTION = "WATER DAMAGE CLASSIFICATION";

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => warn.mockRestore());

describe("main PDF follows the claim profile", () => {
  it("a Biohazard report prints its own title, classification and S540", async () => {
    const text = await pdfText(
      await generateIICRCReportPDF({
        id: "ra8899-bio",
        hazardType: "Biohazard",
        reportNumber: "BH-2026-000001",
      }),
    );
    expect(text).toContain("Trauma / Biohazard");
    expect(text).toContain("CLAIM CLASSIFICATION");
    expect(text).toContain(`Aligned to IICRC ${standardCite("S540")}`);
    expect(text).not.toMatch(WATER_TITLE);
    expect(text).not.toContain(WATER_SECTION);
    expect(text).not.toContain("WATER CATEGORY");
    expect(text).not.toContain("DRYING GOAL BASIS");
    expect(text).not.toContain("S500");
  });

  it("hazardType Biohazard wins over a WATER inspection stamp (conflict case)", async () => {
    const text = await pdfText(
      await generateIICRCReportPDF({
        id: "ra8899-conflict",
        hazardType: "Biohazard",
        claimType: "WATER",
      }),
    );
    expect(text).toContain("Trauma / Biohazard");
    expect(text).toContain(`References ${standardDesignation("S540")}`);
    expect(text).not.toMatch(WATER_TITLE);
    expect(text).not.toContain("S500");
  });

  it("a report with no hazardType stays water even with a BIOHAZARD stamp", async () => {
    const text = await pdfText(
      await generateIICRCReportPDF({
        id: "ra8899-stamp",
        hazardType: null,
        claimType: "BIOHAZARD",
      }),
    );
    expect(text).toMatch(WATER_TITLE);
    expect(text).not.toContain("Trauma / Biohazard");
    // Amendment 4 (Codex round 2): the header and footer follow the same
    // profile as the body, so the stamp cannot make them cite S540.
    expect(text).toContain(`Aligned to ${customerStandardCite("S500")}`);
    expect(text).toContain(`References ${customerStandardDesignation("S500")}`);
    expect(text).not.toContain("S540");
  });

  it("a Water report with a BIOHAZARD stamp names S500, never S540 (Codex round 2)", async () => {
    const text = await pdfText(
      await generateIICRCReportPDF({
        id: "ra8899-water-stamp",
        hazardType: "Water",
        claimType: "BIOHAZARD",
      }),
    );
    expect(text).toMatch(WATER_TITLE);
    expect(text).toContain(WATER_SECTION);
    expect(text).toContain(`Aligned to ${customerStandardCite("S500")}`);
    expect(text).toContain(`References ${customerStandardDesignation("S500")}`);
    expect(text).not.toContain("S540");
  });

  it("a populated Biohazard report prints no water sections (Codex round 1)", async () => {
    const text = await pdfText(
      await generateIICRCReportPDF({
        id: "ra8899-bio-populated",
        hazardType: "Biohazard",
        waterCategory: "3",
        waterClass: "2",
        scopeAreas: [
          { roomName: "Bedroom", material: "Carpet", category: "3", class: "2", area: 12 },
        ],
        moistureReadings: [
          { location: "Bedroom", surfaceType: "Carpet", moistureLevel: 40, depth: "Surface" },
        ],
        psychrometricReadings: [
          { location: "Bedroom", temperature: 22, humidity: 60 },
        ],
      } as Parameters<typeof generateIICRCReportPDF>[0]),
    );
    expect(text).toContain("Trauma / Biohazard");
    expect(text).not.toContain("MOISTURE READINGS");
    expect(text).not.toContain("PSYCHROMETRIC");
    expect(text).not.toContain("S500");
    expect(text).not.toMatch(/Cat 3/);
  });

  it("a Water report keeps the water title, classification and S500 (positive control)", async () => {
    const text = await pdfText(
      await generateIICRCReportPDF({
        id: "ra8899-water",
        hazardType: "Water",
        claimType: "WATER",
        waterCategory: "2",
        waterClass: "2",
      }),
    );
    expect(text).toMatch(WATER_TITLE);
    expect(text).toContain(WATER_SECTION);
    expect(text).toContain("DRYING GOAL BASIS");
    expect(text).toContain(`Aligned to ${customerStandardCite("S500")}`);
    expect(text).not.toContain("Trauma / Biohazard");
  });

  it("a legacy report with no claim type at all stays water", async () => {
    const text = await pdfText(
      await generateIICRCReportPDF({ id: "ra8899-legacy" }),
    );
    expect(text).toMatch(WATER_TITLE);
    expect(text).toContain(WATER_SECTION);
  });
});
