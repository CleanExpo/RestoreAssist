// @vitest-environment node
/**
 * RA-8775: the four routes that print a stored report text document.
 *
 * The real GET handlers run. Each PDF assertion reads the strings back from
 * the PDF's own content streams. Session, price check, reach and database are
 * stubbed, so the access tests prove the WIRING (the route asks the reach
 * helper and hands its answer to the query); the reach helper itself is
 * proven in lib/auth and, on a real database, in
 * read-routes.org-reach.integration.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { PDFDocument } from "pdf-lib";
import JSZip from "jszip";
import { buildStructuredBasicReport } from "@/lib/reports/build-structured-report";
import {
  pdfDrawnStrings,
  pdfDrawnText,
} from "@/lib/reports/__tests__/helpers/pdf-drawn-text";

const REACH = { OR: [{ userId: "owner1" }, { organizationId: "org1" }] };

const h = vi.hoisted(() => ({
  report: {} as Record<string, unknown>,
  /** Report ids the stubbed reach lets this caller see. */
  visible: true,
  money: { ok: true } as { ok: boolean; status?: number; reason?: string },
  reach: { ok: true } as { ok: boolean; status?: number; reason?: string },
  reportWhere: [] as unknown[],
  inspection: null as unknown,
  forms: [] as unknown[],
  sketch: { fail: false, opts: [] as unknown[] },
  photos: { fail: false, opts: [] as unknown[] },
  formFail: false,
}));

vi.mock("next-auth", () => ({
  getServerSession: vi.fn(async () => ({ user: { id: "owner1" } })),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/auth/redact-money", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  assertMoneyViewer: vi.fn(async () => h.money),
}));
vi.mock("@/lib/auth/assert-tenancy", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  resolveReportFinancialReach: vi.fn(async () =>
    h.reach.ok ? { ok: true, data: REACH } : h.reach,
  ),
}));
vi.mock("@/lib/prisma", () => {
  const find = vi.fn(async ({ where }: { where: unknown }) => {
    h.reportWhere.push(where);
    return h.visible ? h.report : null;
  });
  return {
    prisma: {
      user: { findUnique: vi.fn(async () => ({ id: "owner1" })) },
      report: { findFirst: find, findUnique: find },
      inspection: { findFirst: vi.fn(async () => h.inspection) },
      authorityFormInstance: { findMany: vi.fn(async () => h.forms) },
    },
  };
});
vi.mock("@/lib/documents/render-authority-form", () => ({
  AUTHORITY_FORM_RENDER_INCLUDE: {},
  renderAuthorityFormPdf: vi.fn(async () => {
    if (h.formFail) throw new Error("form cannot be drawn");
    const doc = await PDFDocument.create();
    doc.addPage();
    return { bytes: await doc.save() };
  }),
}));
vi.mock("@/lib/reports/claim-sketch-floors", () => ({
  claimSketchesToFloors: vi.fn(async () => []),
}));
vi.mock("@/lib/reports/append-sketch-pages", () => ({
  appendSketchPages: vi.fn(async (bytes: Uint8Array, _floors: unknown, opts: unknown) => {
    h.sketch.opts.push(opts);
    if (h.sketch.fail) throw new Error("sketch cannot be drawn");
    return bytes;
  }),
}));
vi.mock("@/lib/reports/inspection-photos-to-images", () => ({
  photoOwnerFolders: vi.fn(() => []),
  prepareReportPhotos: vi.fn(async () => ({ photos: [], missing: 0 })),
}));
vi.mock("@/lib/reports/append-photo-pages", () => ({
  appendPhotoPages: vi.fn(async (bytes: Uint8Array, _photos: unknown, opts: unknown) => {
    h.photos.opts.push(opts);
    if (h.photos.fail) throw new Error("photos cannot be drawn");
    return bytes;
  }),
}));

import { GET as packageGET } from "../[id]/export-package/route";
import { GET as scopeGET } from "../[id]/download-scope/route";
import { GET as costGET } from "../[id]/download-cost-estimation/route";
import { GET as inspectionGET } from "../[id]/download-inspection-report/route";

type Handler = (
  request: NextRequest,
  context: { params: Promise<{ id: string }> },
) => Promise<Response>;

const call = (handler: Handler, format = "pdf") =>
  handler(new NextRequest(`http://x/api/reports/r1/x?format=${format}`), {
    params: Promise.resolve({ id: "r1" }),
  });

const LONG =
  "Moisture was found behind the kitchen cabinets and the wall must be opened before the 14th. Do NOT remove the ceiling: asbestos is suspected there.";
/**
 * RA-8796: a Basic or Enhanced report exactly as the builder stores it, with
 * an equipment line (so the price rules are on the printed path).
 */
const structuredReport = (currentLgrRate: number | null = 85) =>
  JSON.stringify(
    buildStructuredBasicReport({
      report: {
        id: "r1",
        reportNumber: "R-1",
        clientName: "Jordan Example",
        propertyAddress: "12 Smith St",
        technicianName: "Sam Technician",
        estimatedDryingDuration: 4,
        buildingAge: "1950",
      },
      analysis: { waterSource: "Burst flexi hose" },
      stateInfo: null,
      equipmentSelection: [{ groupId: "lgr-85", quantity: 2, dailyRate: 0 }],
      pricingConfig: { dehumidifierLGRDailyRate: currentLgrRate },
      inspectionData: {
        moistureReadings: [{ location: "Kitchen", moistureLevel: 22 }],
        scopeItems: [{ isSelected: true, description: "Remove wet carpet", quantity: 12, unit: "m2" }],
      },
    } as Parameters<typeof buildStructuredBasicReport>[0]),
  );
const STRUCTURED = structuredReport();
/** The older visual format (header and summaryMetrics): not a restoration report. */
const LEGACY_VISUAL = JSON.stringify({
  header: { reportTitle: "Restoration Inspection Report" },
  summaryMetrics: { roomsAffected: 3 },
});
/** Sections the structured report must print, whatever the format. */
const STRUCTURED_SECTIONS = [
  "Professional Restoration Inspection Report",
  "Executive Summary",
  "Prepared for: Jordan Example",
  "Water Source: Burst flexi hose",
  "Remove wet carpet",
  "Equipment Deployment",
];
const ODD_TEXT = [
  "\u26A0\uFE0F Amber Warning: Occupied",
  "Humidity \u2265 60 percent",
  "Client: Nguy\u1EC5n V\u0103n A",
  "Step 1 \u2192 Step 2",
];
const count = (haystack: string, needle: string) => haystack.split(needle).length - 1;
/** The first thing printed on the first page, after the page marks. */
const firstContent = (strings: string[]) =>
  strings.find((line) => !/PRELIMINARY ASSESSMENT|AI-ASSISTED DRAFT/.test(line));

const ROUTES: Array<{ name: string; handler: Handler; field: string }> = [
  { name: "export-package", handler: packageGET, field: "detailedReport" },
  { name: "download-scope", handler: scopeGET, field: "scopeOfWorksDocument" },
  { name: "download-cost-estimation", handler: costGET, field: "costEstimationDocument" },
  { name: "download-inspection-report", handler: inspectionGET, field: "detailedReport" },
];

beforeEach(() => {
  h.report = {
    id: "r1",
    userId: "tech1",
    reportNumber: "R-1",
    propertyAddress: "12 Smith St",
    createdAt: new Date("2026-11-01"),
    updatedAt: new Date("2026-11-01"),
    detailedReport: LONG,
    scopeOfWorksDocument: LONG,
    costEstimationDocument: LONG,
    // Confirmed by the holder: no AI ownership mark unless a test clears this.
    reportOwnershipAcknowledgedAt: new Date("2026-11-02"),
  };
  h.visible = true;
  h.money = { ok: true };
  h.reach = { ok: true };
  h.reportWhere.length = 0;
  h.inspection = null;
  h.forms = [];
  h.sketch = { fail: false, opts: [] };
  h.photos = { fail: false, opts: [] };
  h.formFail = false;
});

async function pdfText(response: Response) {
  expect(response.status).toBe(200);
  return pdfDrawnText(await response.arrayBuffer());
}

describe("RA-8775 no text is lost", () => {
  for (const route of ROUTES) {
    it(`${route.name}: a long line is printed to its last word`, async () => {
      const text = await pdfText(await call(route.handler));
      expect(text).toContain(LONG);
    });

    it(`${route.name}: every word of a 1,000 character line and a 300 character word`, async () => {
      const words = Array.from({ length: 200 }, (_, i) => `w${i}x`);
      const word = "ABCDEFGHIJ".repeat(30);
      h.report[route.field] = `${words.join(" ")}\n${word}`;
      const response = await call(route.handler);
      expect(response.status).toBe(200);
      const bytes = await response.arrayBuffer();
      expect(pdfDrawnText(bytes)).toContain(words.join(" "));
      expect(pdfDrawnStrings(bytes).join("")).toContain(word);
    });
  }

  it("export-package: the PDF inside the ZIP prints the long line", async () => {
    const response = await call(packageGET, "zip");
    expect(response.status).toBe(200);
    const zip = await JSZip.loadAsync(Buffer.from(await response.arrayBuffer()));
    const name = Object.keys(zip.files).find((n) => n.endsWith(".pdf"));
    expect(name).toBeTruthy();
    const text = pdfDrawnText(await zip.files[name!].async("arraybuffer"));
    expect(count(text, LONG)).toBe(3);
  });

  it("export-package: a long ## heading wraps instead of running off the page", async () => {
    const heading = Array.from({ length: 40 }, (_, i) => `part${i}`).join(" ");
    h.report.detailedReport = `## ${heading}`;
    const bytes = await (await call(packageGET)).arrayBuffer();
    expect(pdfDrawnText(bytes)).toContain(heading);
    // Drawn as several lines, not as one string that leaves the page.
    expect(pdfDrawnStrings(bytes).some((s) => s.includes(heading))).toBe(false);
  });
});

describe("RA-8775 no character fails an export", () => {
  for (const route of ROUTES) {
    for (const odd of ODD_TEXT) {
      it(`${route.name} answers 200 with ${JSON.stringify(odd)}`, async () => {
        h.report[route.field] = odd;
        const response = await call(route.handler);
        expect(response.status).toBe(200);
      });
    }

    it(`${route.name} keeps the meaning of the odd characters`, async () => {
      h.report[route.field] = `${ODD_TEXT.join("\n")}\nIndoor \u2264 500 spores`;
      const text = await pdfText(await call(route.handler));
      expect(text).toContain("[!] Amber Warning: Occupied");
      expect(text).toContain("Humidity >= 60 percent");
      expect(text).toContain("Client: Nguyen Van A");
      expect(text).toContain("Step 1 -> Step 2");
      expect(text).toContain("Indoor <= 500 spores");
    });
  }

  it("export-package: the zip also answers 200 with a warning sign", async () => {
    h.report.detailedReport = ODD_TEXT[0];
    expect((await call(packageGET, "zip")).status).toBe(200);
  });

  it("a report number with odd characters fails neither the printed text nor the file name", async () => {
    h.report.reportNumber = 'R\u22121 \u2192 A/B "x" Nguy\u1EC5n';
    for (const route of [scopeGET, costGET, inspectionGET]) {
      const response = await call(route);
      expect(response.status).toBe(200);
      const disposition = response.headers.get("Content-Disposition") ?? "";
      expect(disposition).toMatch(/^attachment; filename="[A-Za-z0-9._-]+\.pdf"$/);
      expect(disposition).toContain("R-1-A-B-x-Nguyen.pdf");
      expect(pdfDrawnText(await response.arrayBuffer())).toContain(
        'Claim Reference: R-1 -> A/B "x" Nguyen',
      );
    }
  });

  it("export-package: the address and report number reach the sketch and photo pages cleaned", async () => {
    h.report.propertyAddress = "12 Nguy\u1EC5n St \u2192 rear\nUnit 2";
    h.report.reportNumber = "R\u22121 \u26A0";
    h.inspection = { id: "i1", claimSketches: [], photos: [], _count: { photos: 0 } };
    expect((await call(packageGET)).status).toBe(200);
    const expected = {
      propertyAddress: "12 Nguyen St -> rear Unit 2",
      reportNumber: "R-1 [!]",
    };
    expect(h.sketch.opts).toEqual([expected]);
    expect(h.photos.opts).toEqual([{ ...expected, missingCount: 0 }]);
  });
});

describe("RA-8775 / RA-8796 a structured report is printed, never as JSON", () => {
  const noJson = (text: string) => {
    expect(text).not.toContain("restoration_inspection_report");
    expect(text).not.toContain('{"');
    expect(text).not.toContain('":');
  };

  it("export-package pdf: the inspection report prints its sections and nothing is left out", async () => {
    h.report.detailedReport = STRUCTURED;
    const response = await call(packageGET);
    expect(response.status).toBe(200);
    expect(response.headers.get("X-Package-Not-Included")).toBe("0");
    const bytes = await response.arrayBuffer();
    const strings = pdfDrawnStrings(bytes);
    const text = pdfDrawnText(bytes);
    noJson(text);
    expect(firstContent(strings)).not.toBe("Not included in this package");
    expect(text).toContain("Professional Inspection Report");
    expect(text).not.toContain("Not included in this package");
    expect(text).not.toContain("structured format");
    for (const section of STRUCTURED_SECTIONS) expect(text).toContain(section);
    // The other two documents still print.
    expect(count(text, LONG)).toBe(2);
  });

  it("export-package zip: the PDF inside prints the same sections", async () => {
    h.report.detailedReport = STRUCTURED;
    const response = await call(packageGET, "zip");
    expect(response.status).toBe(200);
    expect(response.headers.get("X-Package-Not-Included")).toBe("0");
    const zip = await JSZip.loadAsync(Buffer.from(await response.arrayBuffer()));
    const name = Object.keys(zip.files).find((n) => n.endsWith(".pdf"))!;
    const text = pdfDrawnText(await zip.files[name].async("arraybuffer"));
    noJson(text);
    for (const section of STRUCTURED_SECTIONS) expect(text).toContain(section);
    expect(text).not.toContain("Not included in this package");
  });

  it("export-package word: the file carries the sections, not the JSON or a notice", async () => {
    h.report.detailedReport = STRUCTURED;
    const response = await call(packageGET, "word");
    expect(response.status).toBe(200);
    const zip = await JSZip.loadAsync(Buffer.from(await response.arrayBuffer()));
    const xml = await zip.file("word/document.xml")!.async("string");
    noJson(xml);
    expect(xml).not.toContain("Not included in this package");
    for (const section of STRUCTURED_SECTIONS) {
      expect(xml).toContain(section.replace("&", "&amp;"));
    }
    expect(xml).toContain("Do NOT remove the ceiling");
  });

  it("export-package: a structured report alone makes a package, in every format", async () => {
    h.report = { ...h.report, detailedReport: STRUCTURED, scopeOfWorksDocument: null, costEstimationDocument: null };
    for (const format of ["pdf", "zip", "word"]) {
      expect((await call(packageGET, format)).status).toBe(200);
    }
    expect((await call(packageGET, "json")).status).toBe(200);
  });

  it("download-inspection-report prints a structured report (200)", async () => {
    h.report.detailedReport = STRUCTURED;
    const response = await call(inspectionGET);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/pdf");
    const text = pdfDrawnText(await response.arrayBuffer());
    noJson(text);
    for (const section of STRUCTURED_SECTIONS) expect(text).toContain(section);
    // Printed through the one renderer: the claim reference lines are there.
    expect(text).toContain("Claim Reference: R-1");
  });

  it("a price that is not set prints Rate not set in the package and the download, never $0.00", async () => {
    h.report.detailedReport = structuredReport(null);
    const packageText = await pdfText(await call(packageGET));
    const downloadText = await pdfText(await call(inspectionGET));
    for (const text of [packageText, downloadText]) {
      expect(text).toContain("Daily rate: Rate not set");
      expect(text).toContain("Total Equipment Cost: Rate not set");
      expect(text).not.toContain("$0.00");
    }
  });

  it("the legacy visual JSON is still left out of the package pdf, and the first page says so", async () => {
    h.report.detailedReport = LEGACY_VISUAL;
    const response = await call(packageGET);
    expect(response.headers.get("X-Package-Not-Included")).toBe("1");
    const bytes = await response.arrayBuffer();
    const strings = pdfDrawnStrings(bytes);
    const text = pdfDrawnText(bytes);
    expect(text).not.toContain("summaryMetrics");
    expect(text).not.toContain('{"');
    expect(firstContent(strings)).toBe("Not included in this package");
    expect(text).toContain("Professional Inspection Report: This document is saved in the structured format");
    expect(count(text, LONG)).toBe(2);
  });

  it("the legacy visual JSON is still left out of the word file, and the file says so", async () => {
    h.report.detailedReport = LEGACY_VISUAL;
    const response = await call(packageGET, "word");
    expect(response.status).toBe(200);
    const zip = await JSZip.loadAsync(Buffer.from(await response.arrayBuffer()));
    const xml = await zip.file("word/document.xml")!.async("string");
    expect(xml).not.toContain("summaryMetrics");
    expect(xml).toContain("Not included in this package");
    expect(xml).toContain("structured format");
    expect(xml).toContain("Do NOT remove the ceiling");
  });

  it("the legacy visual JSON alone gives a clear refusal, not a blank package", async () => {
    h.report = { ...h.report, detailedReport: LEGACY_VISUAL, scopeOfWorksDocument: null, costEstimationDocument: null };
    for (const format of ["pdf", "zip", "word"]) {
      const response = await call(packageGET, format);
      expect(response.status).toBe(422);
      expect(JSON.stringify(await response.json())).toContain("structured format");
    }
    // The raw data export is still available.
    expect((await call(packageGET, "json")).status).toBe(200);
  });

  it("download-inspection-report refuses the legacy visual JSON with the reason", async () => {
    h.report.detailedReport = LEGACY_VISUAL;
    const response = await call(inspectionGET);
    expect(response.status).toBe(422);
    expect(JSON.stringify(await response.json())).toContain("structured format");
  });

  it("other stored JSON (not a restoration report) is refused the same way", async () => {
    h.report.detailedReport = JSON.stringify({ type: "something_else", rows: [1, 2] });
    expect((await call(inspectionGET)).status).toBe(422);
    const response = await call(packageGET);
    expect(response.headers.get("X-Package-Not-Included")).toBe("1");
  });

  it("a stored JSON array or JSON cut short is never printed raw", async () => {
    for (const stored of [
      JSON.stringify([{ type: "restoration_inspection_report", rows: [1] }]),
      '{"type":"restoration_inspection_report","header":{"reportNumber":"RPT-1"',
    ]) {
      h.report.detailedReport = stored;
      expect((await call(inspectionGET)).status).toBe(422);
      const response = await call(packageGET);
      expect(response.headers.get("X-Package-Not-Included")).toBe("1");
      expect(await pdfText(response)).not.toContain("restoration_inspection_report");
    }
  });

  it("download-scope and download-cost-estimation refuse stored JSON with the reason, never print it", async () => {
    for (const stored of [
      JSON.stringify({ type: "something_else", rows: [1, 2] }),
      JSON.stringify([{ rows: [1] }]),
      '{"type":"something_else","rows":[1,',
    ]) {
      h.report.scopeOfWorksDocument = stored;
      h.report.costEstimationDocument = stored;
      for (const handler of [scopeGET, costGET]) {
        const response = await call(handler);
        expect(response.status).toBe(422);
        expect(JSON.stringify(await response.json())).toContain("structured format");
      }
    }
  });

  it("control: a scope or cost text that merely starts with a brace still prints", async () => {
    h.report.scopeOfWorksDocument = "{draft} Remove wet carpet.";
    h.report.costEstimationDocument = "[Draft] Labour 4 hours.";
    expect(await pdfText(await call(scopeGET))).toContain("{draft} Remove wet carpet.");
    expect(await pdfText(await call(costGET))).toContain("[Draft] Labour 4 hours.");
  });

  it("an inspection cost line with no rate prints Rate not set from builder to PDF, never $0.00", async () => {
    h.report.detailedReport = JSON.stringify(
      buildStructuredBasicReport({
        report: { id: "r1", reportNumber: "R-1", clientName: "Jordan Example", propertyAddress: "12 Smith St" },
        analysis: null,
        stateInfo: null,
        equipmentSelection: [],
        pricingConfig: {},
        inspectionData: {
          costEstimates: [
            { description: "Unpriced repair", quantity: 1, unit: "job", rate: null, total: null },
            { description: "Priced repair", quantity: 2, unit: "hr", rate: 50, total: 100 },
          ],
        },
      } as unknown as Parameters<typeof buildStructuredBasicReport>[0]),
    );
    const text = await pdfText(await call(inspectionGET));
    expect(text).toContain("Unpriced repair; Quantity: 1 job; Rate: Rate not set; Total: Rate not set");
    expect(text).toContain("Priced repair; Quantity: 2 hr; Rate: $50.00; Total: $100.00");
    expect(text).not.toContain("$0.00");
    // The job total is blocked, not a sum that leaves the unpriced line out.
    expect(text).not.toContain("remediation works is $100.00");
    expect(text).toContain("Preliminary cost estimate: Rate not set.");
  });

  it("control: a text report that merely starts with a brace still prints", async () => {
    h.report.detailedReport = "{draft} Moisture found in the hallway.";
    expect(await pdfText(await call(inspectionGET))).toContain("{draft} Moisture found in the hallway.");
  });
});

describe("RA-8775 marks and version history", () => {
  const manyLines = Array.from({ length: 200 }, (_, i) => `Line ${i}`).join("\n");

  const longHistory = JSON.stringify(
    Array.from({ length: 30 }, (_, i) => ({ version: i + 1, action: `Edit ${i + 1}`, date: "2026-11-01" })),
  );

  it("export-package: the PRELIMINARY mark is on every page, the version history included", async () => {
    h.report = {
      ...h.report,
      detailedReport: manyLines,
      scopeOfWorksDocument: null,
      costEstimationDocument: null,
      versionHistory: longHistory,
    };
    const bytes = await (await call(packageGET)).arrayBuffer();
    const pages = (await PDFDocument.load(bytes)).getPageCount();
    expect(pages).toBeGreaterThanOrEqual(6);
    expect(count(pdfDrawnText(bytes), "PRELIMINARY ASSESSMENT")).toBe(pages);
  });

  it("export-package: an unconfirmed AI draft carries the ownership mark on every content page", async () => {
    h.report = {
      ...h.report,
      detailedReport: manyLines,
      scopeOfWorksDocument: null,
      costEstimationDocument: null,
      aiDraftGeneratedAt: new Date("2026-11-01"),
      reportOwnershipAcknowledgedAt: null,
      versionHistory: longHistory,
    };
    const bytes = await (await call(packageGET)).arrayBuffer();
    const pages = (await PDFDocument.load(bytes)).getPageCount();
    // Two per page: the diagonal watermark and the header line.
    expect(count(pdfDrawnText(bytes), "AI-ASSISTED DRAFT")).toBe(pages * 2);
  });

  it("control: a confirmed report carries no ownership mark", async () => {
    expect(count(await pdfText(await call(packageGET)), "AI-ASSISTED DRAFT")).toBe(0);
  });

  it("export-package: all 30 versions print", async () => {
    h.report.versionHistory = JSON.stringify(
      Array.from({ length: 30 }, (_, i) => ({ version: i + 1, action: `Edit ${i + 1}`, date: "2026-11-01" })),
    );
    const text = await pdfText(await call(packageGET));
    for (let i = 1; i <= 30; i++) expect(text).toContain(`Version ${i}: Edit ${i}`);
  });
});

describe("RA-8775 the package names what is missing", () => {
  beforeEach(() => {
    h.inspection = { id: "i1", claimSketches: [], photos: [], _count: { photos: 0 } };
    h.forms = [{ id: "f1" }, { id: "f2" }];
  });

  it("control: nothing missing, no notice page", async () => {
    const response = await call(packageGET);
    expect(response.headers.get("X-Package-Not-Included")).toBe("0");
    const bytes = await response.arrayBuffer();
    expect(pdfDrawnText(bytes)).not.toContain("Not included in this package");
    // 3 documents + version history + 2 signed forms.
    expect((await PDFDocument.load(bytes)).getPageCount()).toBe(6);
  });

  it("names floor plans, photos and signed forms that could not be added", async () => {
    h.sketch.fail = true;
    h.photos.fail = true;
    h.formFail = true;
    const response = await call(packageGET);
    expect(response.status).toBe(200);
    expect(response.headers.get("X-Package-Not-Included")).toBe("3");
    const bytes = await response.arrayBuffer();
    const strings = pdfDrawnStrings(bytes);
    const text = pdfDrawnText(bytes);
    expect(firstContent(strings)).toBe("Not included in this package");
    expect(text).toContain("Floor plans: could not be added to this package.");
    expect(text).toContain("Photos: could not be added to this package.");
    expect(text).toContain("Signed authority forms: 2 of 2 could not be added to this package.");
    // The documents still print after the notice.
    expect(count(text, LONG)).toBe(3);
  });

  it("the notice page carries the PRELIMINARY and AI-draft marks like every other text page", async () => {
    h.inspection = null;
    h.forms = [];
    h.sketch.fail = true;
    h.report = {
      ...h.report,
      detailedReport: LEGACY_VISUAL,
      aiDraftGeneratedAt: new Date("2026-11-01"),
      reportOwnershipAcknowledgedAt: null,
    };
    const bytes = await (await call(packageGET)).arrayBuffer();
    const doc = await PDFDocument.load(bytes);
    expect(pdfDrawnStrings(bytes)).toContain("Not included in this package");
    // No floor plan, photo or form page here: every page is a text page.
    const pages = doc.getPageCount();
    const text = pdfDrawnText(bytes);
    expect(count(text, "PRELIMINARY ASSESSMENT")).toBe(pages);
    expect(count(text, "AI-ASSISTED DRAFT")).toBe(pages * 2);
  });

  it("names every signed form when the merge itself fails", async () => {
    // The first PDF the route opens is the merge target for the signed forms.
    const spy = vi
      .spyOn(PDFDocument, "load")
      .mockImplementationOnce(async () => {
        throw new Error("cannot open the package");
      });
    const response = await call(packageGET);
    spy.mockRestore();
    expect(response.status).toBe(200);
    expect(response.headers.get("X-Package-Not-Included")).toBe("1");
    expect(pdfDrawnText(await response.arrayBuffer())).toContain(
      "Signed authority forms: 2 of 2 could not be added to this package.",
    );
  });

  it("the zip's PDF carries the same notice", async () => {
    h.photos.fail = true;
    const response = await call(packageGET, "zip");
    expect(response.headers.get("X-Package-Not-Included")).toBe("1");
    const zip = await JSZip.loadAsync(Buffer.from(await response.arrayBuffer()));
    const name = Object.keys(zip.files).find((n) => n.endsWith(".pdf"))!;
    const text = pdfDrawnText(await zip.files[name].async("arraybuffer"));
    expect(text).toContain("Photos: could not be added to this package.");
    expect(text).not.toContain("Floor plans:");
  });
});

describe("RA-8775 access follows the financial reach and keeps the price check", () => {
  for (const route of ROUTES) {
    it(`${route.name}: an owner reads a technician's report (200) through the reach, with no creator filter`, async () => {
      // The fixture report belongs to tech1; the caller is owner1.
      const response = await call(route.handler);
      expect(response.status).toBe(200);
      expect(h.reportWhere).toEqual([{ AND: [{ id: "r1" }, REACH] }]);
      expect(JSON.stringify(h.reportWhere)).not.toContain('"userId":"owner1"},{"id"');
    });

    it(`${route.name}: a technician is refused 403 before any report query`, async () => {
      h.money = { ok: false, status: 403, reason: "Prices are not available for your role." };
      const response = await call(route.handler);
      expect(response.status).toBe(403);
      expect(h.reportWhere).toEqual([]);
    });

    it(`${route.name}: a report outside the reach (another business) is 404`, async () => {
      h.visible = false;
      const response = await call(route.handler);
      expect(response.status).toBe(404);
      expect(h.reportWhere).toEqual([{ AND: [{ id: "r1" }, REACH] }]);
    });

    it(`${route.name}: a refused reach is passed on and no report is queried`, async () => {
      h.reach = { ok: false, status: 404, reason: "Not found" };
      const response = await call(route.handler);
      expect(response.status).toBe(404);
      expect(h.reportWhere).toEqual([]);
    });
  }
});
