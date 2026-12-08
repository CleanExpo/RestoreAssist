import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// RA-8773: the one renderer of the report PDF, called by the PDF route and by
// the bulk ZIP route. What it draws for a fixed report is pinned through the
// PDF route in app/api/reports/[id]/pdf/__tests__/route.render-parity.test.ts.
// This file covers what the callers rely on: the three answers, and that the
// renderer itself decides nothing about access or rate limits.

const reportFindUnique = vi.fn();
vi.mock("@/lib/prisma", () => ({
  prisma: { report: { findUnique: (...a: unknown[]) => reportFindUnique(...a) } },
}));
const generateIICRCReportPDF = vi.fn();
vi.mock("@/lib/generate-iicrc-report-pdf", () => ({
  generateIICRCReportPDF: (...a: unknown[]) => generateIICRCReportPDF(...a),
}));
vi.mock("@/lib/reports/claim-sketch-floors", () => ({
  claimSketchesToFloors: async () => [],
}));
vi.mock("@/lib/reports/append-sketch-pages", () => ({
  appendSketchPages: async (bytes: unknown) => bytes,
}));
vi.mock("@/lib/reports/inspection-photos-to-images", () => ({
  photoOwnerFolders: () => [],
  prepareReportPhotos: async () => ({ photos: [], missing: 0 }),
}));
const appendPhotoPages = vi.fn();
vi.mock("@/lib/reports/append-photo-pages", () => ({
  appendPhotoPages: (...a: unknown[]) => appendPhotoPages(...a),
}));

import {
  MAX_REPORT_PDF_BYTES,
  renderReportPdf,
} from "@/lib/reports/render-report-pdf";

const REPORT = {
  id: "r1",
  reportNumber: "RPT-1",
  moistureReadings: null,
  psychrometricReadings: null,
  psychrometricAssessment: null,
  equipmentSelection: null,
  scopeAreas: null,
  user: null,
  client: null,
  inspection: null,
};

beforeEach(() => {
  reportFindUnique.mockReset();
  generateIICRCReportPDF.mockReset();
  appendPhotoPages.mockReset();
  reportFindUnique.mockResolvedValue(REPORT);
  generateIICRCReportPDF.mockResolvedValue(new Uint8Array([1]));
  appendPhotoPages.mockResolvedValue(new Uint8Array([37, 80, 68, 70]));
});

describe("renderReportPdf (RA-8773)", () => {
  it("returns the PDF bytes and the report number", async () => {
    const result = await renderReportPdf("r1");
    expect(result).toEqual({
      ok: true,
      bytes: new Uint8Array([37, 80, 68, 70]),
      reportNumber: "RPT-1",
    });
    expect(reportFindUnique.mock.calls[0][0].where).toEqual({ id: "r1" });
  });

  it("stored JSON in the narrative (object, array or cut short) never reaches the PDF builder", async () => {
    for (const stored of [
      JSON.stringify({ type: "restoration_inspection_report" }),
      JSON.stringify([{ type: "restoration_inspection_report" }]),
      '{"type":"restoration_inspection_report","header":{',
    ]) {
      generateIICRCReportPDF.mockClear();
      reportFindUnique.mockResolvedValue({ ...REPORT, detailedReport: stored });
      await renderReportPdf("r1");
      expect(generateIICRCReportPDF.mock.calls[0][0].detailedReport).toBeNull();
    }
    // Control: a written narrative is passed through.
    generateIICRCReportPDF.mockClear();
    reportFindUnique.mockResolvedValue({ ...REPORT, detailedReport: "[Draft] Wet hallway." });
    await renderReportPdf("r1");
    expect(generateIICRCReportPDF.mock.calls[0][0].detailedReport).toBe("[Draft] Wet hallway.");
  });

  it("a report with no number", async () => {
    reportFindUnique.mockResolvedValue({ ...REPORT, reportNumber: null });
    expect(await renderReportPdf("r1")).toMatchObject({ ok: true, reportNumber: null });
  });

  it("a report that does not exist: not-found, nothing drawn", async () => {
    reportFindUnique.mockResolvedValue(null);
    expect(await renderReportPdf("gone")).toEqual({ ok: false, reason: "not-found" });
    expect(generateIICRCReportPDF).not.toHaveBeenCalled();
  });

  it("the per-PDF limit is 60 MB: one byte over is refused with its size", async () => {
    expect(MAX_REPORT_PDF_BYTES).toBe(60 * 1024 * 1024);
    appendPhotoPages.mockResolvedValue({ length: MAX_REPORT_PDF_BYTES + 1 });
    expect(await renderReportPdf("r1")).toEqual({
      ok: false,
      reason: "too-large",
      sizeBytes: MAX_REPORT_PDF_BYTES + 1,
    });
  });

  it("exactly 60 MB is returned", async () => {
    appendPhotoPages.mockResolvedValue({ length: MAX_REPORT_PDF_BYTES });
    expect(await renderReportPdf("r1")).toMatchObject({ ok: true });
  });

  it("an error while drawing is thrown to the caller, not hidden", async () => {
    generateIICRCReportPDF.mockRejectedValue(new Error("draw failed"));
    await expect(renderReportPdf("r1")).rejects.toThrow("draw failed");
  });
});

describe("one renderer, two callers (RA-8773 criterion 2)", () => {
  const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

  it("only the renderer calls the PDF generator and the page appenders", () => {
    const pdfRoute = read("app/api/reports/[id]/pdf/route.ts");
    const zipRoute = read("app/api/reports/bulk-export-zip/route.ts");
    for (const src of [pdfRoute, zipRoute]) {
      expect(src).toMatch(/\brenderReportPdf\b/);
      expect(src).not.toMatch(
        /generateIICRCReportPDF|appendSketchPages|appendPhotoPages|prisma\.report\.findUnique/,
      );
    }
  });

  it("the renderer takes no session and applies no rate limit: its callers do", () => {
    const renderer = read("lib/reports/render-report-pdf.ts");
    expect(renderer).not.toMatch(/getServerSession|applyRateLimit|from "next-auth"/);
    // Each caller checks the price viewer and the financial reach itself.
    for (const p of [
      "app/api/reports/[id]/pdf/route.ts",
      "app/api/reports/bulk-export-zip/route.ts",
    ]) {
      const src = read(p);
      expect(src).toMatch(/\bassertMoneyViewer\s*\(/);
      expect(src).toMatch(/\bresolveReportFinancialReach\s*\(/);
      expect(src).toMatch(/\bapplyRateLimit\s*\(/);
    }
  });
});
