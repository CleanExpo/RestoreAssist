import { beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readZip } from "@/lib/reports/__tests__/read-zip";

// RA-8800: the report.pdf saved in the closed-job and handover packages was
// built from a bare database row: JSON strings where the PDF builder wants
// lists, no business header, no mould, storm or room sections, raw JSON for a
// Basic report and no AI-draft watermark. The package now gets its report
// from the one renderer the Reports page uses. This file builds a package
// through the REAL renderer and checks what reaches the PDF builder.

const inspectionFindUnique = vi.fn();
const reportFindUnique = vi.fn();
vi.mock("@/lib/prisma", () => ({
  prisma: {
    inspection: {
      findUnique: (...a: unknown[]) => inspectionFindUnique(...a),
    },
    report: { findUnique: (...a: unknown[]) => reportFindUnique(...a) },
    invoice: { findFirst: async () => null },
    authorityFormInstance: { findMany: async () => [] },
    claimSketch: { findMany: async () => [] },
  },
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
vi.mock("@/lib/reports/inspection-photos-to-images", async (orig) => ({
  ...(await orig<typeof import("@/lib/reports/inspection-photos-to-images")>()),
  prepareReportPhotos: async () => ({ photos: [], missing: 0 }),
}));
const appendPhotoPages = vi.fn();
vi.mock("@/lib/reports/append-photo-pages", () => ({
  appendPhotoPages: (...a: unknown[]) => appendPhotoPages(...a),
}));
vi.mock("@/lib/documents/render-authority-form", () => ({
  AUTHORITY_FORM_RENDER_INCLUDE: {},
  renderAuthorityFormPdf: vi.fn(),
}));

import { buildJobPackageStream } from "../job-package-zip";
import { MAX_REPORT_PDF_BYTES } from "@/lib/reports/render-report-pdf";

const PDF = new Uint8Array([37, 80, 68, 70, 45, 49]);

/** The report as the database stores it: JSON fields are strings. */
function storedReport(detailedReport: string) {
  return {
    id: "r1",
    reportNumber: "RPT-1",
    propertyAddress: "1 Example St",
    detailedReport,
    reportOwnershipAcknowledgedAt: null,
    moistureReadings: JSON.stringify([
      { location: "Kitchen wall", moistureLevel: 42 },
    ]),
    psychrometricReadings: JSON.stringify([{ room: "Kitchen", rh: 71 }]),
    psychrometricAssessment: null,
    equipmentSelection: null,
    scopeAreas: JSON.stringify([{ name: "Kitchen", areaM2: 12 }]),
  };
}

/** What the relations add, given only when the query asks for them. */
const RELATIONS = {
  user: {
    name: "Tech One",
    email: "tech@example.com",
    businessName: "Example Restorations Pty Ltd",
    businessAddress: "2 Trade St",
    businessABN: "12 345 678 901",
    role: "USER",
    organization: null,
  },
  client: null,
  inspection: {
    id: "insp-1",
    claimType: "MOULD",
    mouldRemediationAssessment: { mouldConditionLevel: 3, labName: "Lab A" },
    stormDamageAssessment: { eventType: "HAIL", windSpeedKmh: 90 },
    roomObservations: [{ roomLabel: "Kitchen", kind: "ODOUR" }],
    _count: { photos: 0, roomObservations: 1 },
    scopeItems: [],
    moistureReadings: [],
    claimSketches: [],
    photos: [],
  },
};

function answerReport(row: ReturnType<typeof storedReport>) {
  reportFindUnique.mockImplementation(
    async (args: { include?: Record<string, unknown> }) => {
      // An honest stand-in: a relation is only there if the query asked.
      const out: Record<string, unknown> = { ...row };
      for (const key of Object.keys(RELATIONS) as Array<
        keyof typeof RELATIONS
      >) {
        if (args?.include?.[key]) out[key] = RELATIONS[key];
      }
      return out;
    },
  );
}

beforeEach(() => {
  inspectionFindUnique.mockReset();
  reportFindUnique.mockReset();
  generateIICRCReportPDF.mockReset();
  appendPhotoPages.mockReset();
  inspectionFindUnique.mockResolvedValue({
    id: "insp-1",
    inspectionNumber: "INS-1",
    userId: "u1",
    workspaceId: null,
    user: { organizationId: "org-1" },
    reportId: "r1",
    auditLogs: [],
    photos: [],
  });
  generateIICRCReportPDF.mockResolvedValue(new Uint8Array([1]));
  appendPhotoPages.mockResolvedValue(PDF);
  answerReport(storedReport("Plain narrative written by the technician."));
});

async function builderInput() {
  const { buffer } = await buildJobPackageStream("insp-1");
  expect(generateIICRCReportPDF).toHaveBeenCalledTimes(1);
  const [data, opts] = generateIICRCReportPDF.mock.calls[0];
  return { data, opts, entries: readZip(buffer) };
}

describe("the job package report PDF is the Reports page report (RA-8800)", () => {
  it("saved moisture readings, scope areas and psychrometric readings reach the builder as lists", async () => {
    const { data } = await builderInput();
    expect(data.moistureReadings).toEqual([
      { location: "Kitchen wall", moistureLevel: 42 },
    ]);
    expect(data.scopeAreas).toEqual([{ name: "Kitchen", areaM2: 12 }]);
    expect(data.psychrometricReadings).toEqual([{ room: "Kitchen", rh: 71 }]);
  });

  it("the mould, storm and room sections and the claim type reach the builder", async () => {
    const { data } = await builderInput();
    expect(data.claimType).toBe("MOULD");
    expect(data.mouldAssessment).toEqual({
      mouldConditionLevel: 3,
      labName: "Lab A",
    });
    expect(data.stormAssessment).toEqual({ eventType: "HAIL", windSpeedKmh: 90 });
    expect(data.roomObservations).toEqual([
      { roomLabel: "Kitchen", kind: "ODOUR" },
    ]);
  });

  it("the business header (technician, business name, ABN) reaches the builder", async () => {
    const { data } = await builderInput();
    expect(data.user).toMatchObject({
      name: "Tech One",
      businessName: "Example Restorations Pty Ltd",
      businessABN: "12 345 678 901",
    });
  });

  it("a Basic or Enhanced report stored as JSON does not print raw code", async () => {
    answerReport(
      storedReport(JSON.stringify({ type: "restoration_inspection_report" })),
    );
    const { data } = await builderInput();
    expect(data.detailedReport).toBeNull();
  });

  it("an unapproved AI draft carries the watermark", async () => {
    const { opts } = await builderInput();
    expect(opts).toMatchObject({ showAiDraftWatermark: true });
  });

  it("an acknowledged report carries no watermark", async () => {
    answerReport({
      ...storedReport("Reviewed narrative."),
      reportOwnershipAcknowledgedAt: new Date("2026-12-01T00:00:00Z"),
    } as ReturnType<typeof storedReport>);
    const { opts } = await builderInput();
    expect(opts).toMatchObject({ showAiDraftWatermark: false });
  });

  it("report.pdf in the ZIP is the renderer's output, the handover co-brand is kept", async () => {
    const theme = { logoUrl: "https://example.com/l.png", primaryColor: "#123456" };
    const { buffer } = await buildJobPackageStream("insp-1", { theme });
    const entries = readZip(buffer);
    const pdf = entries.find((e) => e.name === "report.pdf");
    expect(pdf?.data).toEqual(Buffer.from(PDF));
    expect(entries.some((e) => e.name === "report.MISSING.txt")).toBe(false);
    expect(generateIICRCReportPDF.mock.calls[0][1]).toMatchObject({ theme });
  });

  it("a report past the size limit is named as missing, not silently dropped", async () => {
    appendPhotoPages.mockResolvedValue({ length: MAX_REPORT_PDF_BYTES + 1 });
    const { buffer } = await buildJobPackageStream("insp-1");
    const entries = readZip(buffer);
    expect(entries.some((e) => e.name === "report.pdf")).toBe(false);
    const missing = entries.find((e) => e.name === "report.MISSING.txt");
    expect(missing?.data.toString()).toMatch(/larger than 60 MB/);
  });
});

describe("one owner prepares report data for the PDF builder (RA-8800)", () => {
  const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

  it("the job package holds no report query and no cast into the builder", () => {
    const src = read("lib/exports/job-package-zip.ts");
    expect(src).toMatch(/\brenderReportPdf\b/);
    expect(src).not.toMatch(/prisma\.report\.findUnique/);
    expect(src).not.toMatch(/generateIICRCReportPDF/);
    expect(src).not.toMatch(/as unknown as/);
  });

  it("no file but the renderer calls the PDF builder with data it prepared itself", () => {
    // lib/setup/checks.ts draws a fixed sample to prove the builder works.
    const allowed = new Set([
      "lib/reports/render-report-pdf.ts",
      "lib/setup/checks.ts",
    ]);
    const callers = execFileSync(
      "git",
      [
        "grep",
        "--untracked",
        "-l",
        "-E",
        "generateIICRCReportPDF[[:space:]]*\\(",
        "--",
        "app",
        "lib",
        "components",
      ],
      { encoding: "utf8" },
    )
      .split("\n")
      .filter((f) => /\.tsx?$/.test(f) && !/__tests__|\.test\./.test(f))
      .filter((f) => f !== "lib/generate-iicrc-report-pdf.ts");
    // Control: the search finds the renderer itself.
    expect(callers).toContain("lib/reports/render-report-pdf.ts");
    expect(callers.filter((f) => !allowed.has(f))).toEqual([]);
  });
});
