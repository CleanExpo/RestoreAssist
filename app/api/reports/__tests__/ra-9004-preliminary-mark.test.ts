// @vitest-environment node
/**
 * RA-9004: the PRELIMINARY mark is readable on every page of the report
 * package, the appended photo and signed authority-form pages included.
 *
 * The real GET handler runs, with the real photo-page drawer and the real
 * authority-form drawer. Session, price check, reach, database and photo
 * download are stubbed.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { PDFDocument, PDFPage, type PDFPageDrawTextOptions } from "pdf-lib";
import JSZip from "jszip";
import { pdfDrawnStrings } from "@/lib/reports/__tests__/helpers/pdf-drawn-text";

const h = vi.hoisted(() => ({
  report: {} as Record<string, unknown>,
  photos: [] as unknown[],
  forms: [] as unknown[],
  floorFails: false,
}));

vi.mock("next-auth", () => ({
  getServerSession: vi.fn(async () => ({ user: { id: "owner1" } })),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/auth/redact-money", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  assertMoneyViewer: vi.fn(async () => ({ ok: true })),
}));
vi.mock("@/lib/auth/assert-tenancy", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  resolveReportFinancialReach: vi.fn(async () => ({ ok: true, data: {} })),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    report: { findFirst: vi.fn(async () => h.report) },
    inspection: {
      findFirst: vi.fn(async () => ({
        id: "i1",
        claimSketches: [],
        photos: [],
        _count: { photos: h.photos.length },
      })),
    },
    authorityFormInstance: { findMany: vi.fn(async () => h.forms) },
  },
}));
vi.mock("@/lib/documents/render-authority-form", async () => {
  const { generateAuthorityFormPDF } = await import(
    "@/lib/generate-authority-form-pdf"
  );
  return {
    AUTHORITY_FORM_RENDER_INCLUDE: {},
    renderAuthorityFormPdf: vi.fn(async () => ({
      bytes: await generateAuthorityFormPDF({
        formName: "Authority to Commence",
        companyName: "Example Restoration Pty Ltd",
        companyABN: "00 000 000 000",
        companyPhone: "0400 000 000",
        clientName: "Jordan Example",
        clientAddress: "12 Smith St",
        authorityDescription: "I authorise the works described to proceed.",
        signatures: [],
        date: new Date("2026-11-01"),
      }),
    })),
  };
});
vi.mock("@/lib/reports/claim-sketch-floors", () => ({
  claimSketchesToFloors: vi.fn(async () => {
    if (h.floorFails) throw new Error("floor plan cannot be read");
    return [];
  }),
}));
vi.mock("@/lib/reports/inspection-photos-to-images", () => ({
  photoOwnerFolders: vi.fn(() => []),
  prepareReportPhotos: vi.fn(async () => ({ photos: h.photos, missing: 0 })),
}));

import { GET as packageGET } from "../[id]/export-package/route";

/** A 1x1 PNG. */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

const MARK = "PRELIMINARY ASSESSMENT — NOT FINAL ESTIMATE";

beforeEach(() => {
  h.report = {
    id: "r1",
    reportNumber: "R-1",
    propertyAddress: "12 Smith St",
    createdAt: new Date("2026-11-01"),
    detailedReport: "Moisture was found in the hallway.",
    scopeOfWorksDocument: "Remove wet carpet.",
    reportOwnershipAcknowledgedAt: new Date("2026-11-02"),
  };
  // Seven photos: two photo pages.
  h.photos = Array.from({ length: 7 }, (_, i) => ({
    bytes: PNG,
    isPng: true,
    caption: `Photo ${i + 1}`,
  }));
  h.forms = [{ id: "f1" }];
  h.floorFails = false;
});

const call = (format: string) =>
  packageGET(new NextRequest(`http://x/api/reports/r1/x?format=${format}`), {
    params: Promise.resolve({ id: "r1" }),
  });

/** The strings each page draws, one list per page. */
async function stringsByPage(bytes: ArrayBuffer): Promise<string[][]> {
  const source = await PDFDocument.load(bytes);
  const pages: string[][] = [];
  for (const index of source.getPageIndices()) {
    const single = await PDFDocument.create();
    const [page] = await single.copyPages(source, [index]);
    single.addPage(page);
    pages.push(pdfDrawnStrings(await single.save()));
  }
  return pages;
}

async function packagePdf(format: "pdf" | "zip"): Promise<ArrayBuffer> {
  const response = await call(format);
  expect(response.status).toBe(200);
  const body = await response.arrayBuffer();
  if (format === "pdf") return body;
  const zip = await JSZip.loadAsync(Buffer.from(body));
  const name = Object.keys(zip.files).find((n) => n.endsWith(".pdf"))!;
  return zip.files[name].async("arraybuffer");
}

async function expectOneMarkOnEveryPage(format: "pdf" | "zip") {
  const pages = await stringsByPage(await packagePdf(format));
  // Control: the photo pages and the signed form really are in the package.
  const has = (needle: string) =>
    pages.filter((strings) => strings.some((s) => s.includes(needle))).length;
  expect(has("Photographic Evidence")).toBe(2);
  expect(has("Example Restoration Pty Ltd")).toBe(1);
  const marksPerPage = pages.map(
    (strings) => strings.filter((s) => s === MARK).length,
  );
  expect(marksPerPage).toEqual(pages.map(() => 1));
}

describe("RA-9004 the PRELIMINARY mark is on every package page", () => {
  it("pdf: text, photo and authority-form pages each carry it once", async () => {
    await expectOneMarkOnEveryPage("pdf");
  });

  it("zip: the PDF inside carries it the same way", async () => {
    await expectOneMarkOnEveryPage("zip");
  });

  it("with a 'not included' first page, still once on every page", async () => {
    h.floorFails = true;
    await expectOneMarkOnEveryPage("pdf");
  });
});

describe("RA-9004 the PRELIMINARY mark can be read", () => {
  /** WCAG contrast of a pdf-lib RGB colour against white paper. */
  const contrastOnWhite = (c: { red: number; green: number; blue: number }) => {
    const channel = (v: number) =>
      v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    const luminance =
      0.2126 * channel(c.red) +
      0.7152 * channel(c.green) +
      0.0722 * channel(c.blue);
    return 1.05 / (luminance + 0.05);
  };

  it("every mark is solid, dark on white, at 12 point or more, inside the page", async () => {
    const drawn: Array<{ page: PDFPage; options: PDFPageDrawTextOptions }> = [];
    const original = PDFPage.prototype.drawText;
    const spy = vi
      .spyOn(PDFPage.prototype, "drawText")
      .mockImplementation(function (
        this: PDFPage,
        text: string,
        options: PDFPageDrawTextOptions = {},
      ) {
        if (text === MARK) drawn.push({ page: this, options });
        return original.call(this, text, options);
      });
    const bytes = await packagePdf("pdf");
    spy.mockRestore();

    expect(drawn.length).toBeGreaterThan(0);
    for (const { page, options } of drawn) {
      expect(options.opacity ?? 1).toBe(1);
      expect(options.size ?? 0).toBeGreaterThanOrEqual(12);
      expect(
        contrastOnWhite(
          options.color as { red: number; green: number; blue: number },
        ),
      ).toBeGreaterThanOrEqual(4.5);
      const { width, height } = page.getSize();
      expect(options.y).toBeGreaterThan(height - 40);
      expect(options.y).toBeLessThan(height - 12);
      expect(
        (options.x ?? 0) +
          options.font!.widthOfTextAtSize(MARK, options.size!),
      ).toBeLessThan(width);
    }
    // One per page, so no page escaped the checks above.
    expect(drawn.length).toBe((await PDFDocument.load(bytes)).getPageCount());
  });
});
