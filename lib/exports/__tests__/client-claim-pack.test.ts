import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/reports/render-report-pdf", () => ({ MAX_REPORT_PDF_BYTES: 1, renderReportPdf: vi.fn() }));
vi.mock("@/lib/reports/inspection-photos-to-images", () => ({
  photoSourceFetchUrl: vi.fn(),
  resolvePhotoSource: vi.fn(),
}));
vi.mock("@/lib/invoices/pdf-generator", () => ({ generateInvoicePDF: vi.fn() }));

import { parseCsv } from "@/lib/csv/csv-cell";
import {
  coverLines,
  photoCaptionsCsv,
  photoFileName,
  readingsCsv,
  scopeCsv,
  slug,
} from "../client-claim-pack";

const photo = {
  id: "p1",
  url: "https://x/1.jpg",
  mimeType: "image/jpeg",
  location: "Kitchen",
  description: "Water line on the plasterboard",
  photoStage: "PRE_WORK",
  timestamp: new Date("2026-12-01T00:00:00Z"),
};

describe("claim pack parts", () => {
  it("names photo files by number and caption, safely", () => {
    expect(photoFileName(photo, 0)).toBe("photos/001-kitchen-water-line-on-the-plasterboard.jpg");
    expect(slug("../../etc/passwd")).toBe("etcpasswd");
    expect(slug("")).toBe("photo");
  });

  it("lists every photo's caption, and says when one could not be included", () => {
    const rows = parseCsv(photoCaptionsCsv([photo, { ...photo, id: "p2" }], ["photos/001-a.jpg", null], "AU"));
    expect(rows[0]).toEqual(["File", "Room or area", "What it shows", "Stage", "Taken"]);
    expect(rows[1].slice(0, 4)).toEqual(["001-a.jpg", "Kitchen", "Water line on the plasterboard", "pre work"]);
    expect(rows[2][0]).toBe("(could not be included)");
  });

  it("writes readings with readable units and marks the dry reference", () => {
    const csv = readingsCsv(
      [
        {
          location: "Kitchen",
          affectedArea: "North wall",
          surfaceType: "plasterboard",
          depth: "Surface",
          moistureLevel: 18.5,
          unit: "PERCENT_MC",
          deviceVendor: "Delmhorst",
          deviceModel: "Navigator Pro",
          isBaseline: true,
          recordedAt: new Date("2026-12-02T00:00:00Z"),
        },
      ],
      "AU",
    );
    expect(parseCsv(csv)[1].slice(1)).toEqual([
      "Kitchen", "North wall", "plasterboard", "Surface", "18.5", "% moisture content", "Delmhorst Navigator Pro", "Yes",
    ]);
  });

  it("writes the scope with amounts in the business's money format", () => {
    const csv = scopeCsv([{ category: "Mitigation", description: "Extract water", qty: 2, unit: "hr", subtotal: 150 }], "AU");
    const row = parseCsv(csv)[1];
    expect(row.slice(0, 4)).toEqual(["Mitigation", "Extract water", "2", "hr"]);
    expect(row[4]).toContain("150.00");
  });

  it("cover page speaks to the client and lists what they paid and still owe", () => {
    const lines = coverLines(
      {
        businessName: "Coastal Restoration",
        businessPhone: "07 5555 0000",
        businessEmail: "office@coastal.example",
        clientName: "Jo Citizen",
        propertyAddress: "1 Test St, Clontarf QLD",
        jobNumber: "NIR-2026-12-0001",
        insurerName: "Example Insurance",
        claimNumber: "CLM-123",
        invoices: [{ invoiceNumber: "RA-2026-0001", totalCents: 110_000, amountPaidCents: 55_000, amountDueCents: 55_000 }],
        hasReport: true,
        photoCount: 12,
        readingCount: 40,
        scopeLineCount: 6,
      },
      "AU",
      new Date("2026-12-17T00:00:00Z"),
    ).join("\n");
    expect(lines).toContain("Your claim pack from Coastal Restoration");
    expect(lines).toContain("so you can claim");
    expect(lines).toContain("Your claim number: CLM-123");
    expect(lines).toContain("RA-2026-0001");
    expect(lines).toContain("12 photos");
    expect(lines).toContain("on 07 5555 0000 or on office@coastal.example");
    expect(lines).not.toMatch(/IICRC|S500/);
  });
});
