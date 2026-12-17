import { beforeEach, describe, expect, it, vi } from "vitest";
import JSZip from "jszip";

const inspectionFindUnique = vi.fn();
const invoiceFindMany = vi.fn();
const estimateFindFirst = vi.fn();
const commsFindMany = vi.fn();
vi.mock("@/lib/prisma", () => ({
  prisma: {
    inspection: { findUnique: (...a: unknown[]) => inspectionFindUnique(...a) },
    invoice: { findMany: (...a: unknown[]) => invoiceFindMany(...a) },
    estimate: { findFirst: (...a: unknown[]) => estimateFindFirst(...a) },
    jobCommsEvent: { findMany: (...a: unknown[]) => commsFindMany(...a) },
  },
}));
vi.mock("@/lib/reports/render-report-pdf", () => ({
  MAX_REPORT_PDF_BYTES: 1,
  renderReportPdf: vi.fn().mockResolvedValue({ ok: true, bytes: new Uint8Array([37, 80, 68, 70]) }),
}));
vi.mock("@/lib/reports/inspection-photos-to-images", () => ({
  resolvePhotoSource: vi.fn().mockReturnValue({ kind: "public", url: "https://x/1.jpg" }),
  photoSourceFetchUrl: vi.fn().mockResolvedValue("https://x/1.jpg"),
}));
vi.mock("@/lib/invoices/pdf-generator", () => ({
  generateInvoicePDF: vi.fn().mockResolvedValue(new Uint8Array([37, 80, 68, 70])),
}));

import { buildClientClaimPack } from "../client-claim-pack";

beforeEach(() => {
  vi.clearAllMocks();
  global.fetch = vi.fn().mockResolvedValue({ ok: true, arrayBuffer: async () => new ArrayBuffer(3) }) as never;
  inspectionFindUnique.mockResolvedValue({
    id: "insp_1",
    inspectionNumber: "NIR-2026-12-0001",
    propertyAddress: "1 Test St",
    reportId: "rep_1",
    user: { name: "Owner", email: "o@x", businessName: "Coastal", businessAddress: null, businessLogo: null, businessABN: null, businessPhone: null, businessEmail: null },
    report: { clientName: "Jo", insurerName: null, claimReferenceNumber: null, client: { name: "Jo Citizen" } },
    photos: [{ id: "p1", url: "https://x/1.jpg", mimeType: "image/jpeg", location: "Kitchen", description: "Water line", photoStage: null, timestamp: new Date() }],
    moistureReadings: [{ location: "Kitchen", affectedArea: null, surfaceType: "plaster", depth: "Surface", moistureLevel: 20, unit: "PERCENT_MC", deviceVendor: null, deviceModel: null, isBaseline: false, recordedAt: new Date() }],
  });
  invoiceFindMany.mockResolvedValue([
    { id: "i1", invoiceNumber: "RA-2026-0001", status: "PAID", invoiceDate: new Date(), dueDate: new Date(), paidDate: new Date(), customerName: "Jo", customerEmail: null, customerPhone: null, customerAddress: null, customerABN: null, subtotalExGST: 100, gstAmount: 10, totalIncGST: 110, amountPaid: 110, amountDue: 0, terms: null, footer: null, discountAmount: 0, discountPercentage: null, shippingAmount: 0, lineItems: [], payments: [] },
  ]);
  commsFindMany.mockResolvedValue([]);
  estimateFindFirst.mockResolvedValue({ lineItems: [{ category: "Mitigation", description: "Extract", qty: 1, unit: "hr", subtotal: 100 }] });
});

describe("buildClientClaimPack", () => {
  it("holds the cover page, report, invoice, numbered photos, readings and scope", async () => {
    const pack = await buildClientClaimPack("insp_1", "AU");
    const zip = await JSZip.loadAsync(pack.buffer);
    expect(Object.keys(zip.files).sort()).toEqual(
      [
        "00-Read-me-first.pdf",
        "invoices/",
        "invoices/ra-2026-0001.pdf",
        "moisture-readings.csv",
        "photos/",
        "photos/001-kitchen-water-line.jpg",
        "photos/captions.csv",
        "report.pdf",
        "scope-of-works.csv",
      ].filter((n) => !n.endsWith("/") || zip.files[n]),
    );
    expect(pack.missing).toEqual([]);
    expect(pack.fileName).toBe("Claim pack nir-2026-12-0001.zip");
  });

  it("never includes a draft or cancelled invoice", async () => {
    await buildClientClaimPack("insp_1", "AU");
    expect(invoiceFindMany.mock.calls[0][0].where).toEqual({
      reportId: "rep_1",
      status: { notIn: ["DRAFT", "CANCELLED"] },
    });
  });

  it("only takes the scope from a quote the client accepted", async () => {
    await buildClientClaimPack("insp_1", "AU");
    expect(estimateFindFirst.mock.calls[0][0].where.status).toEqual({ in: ["APPROVED", "LOCKED"] });
  });

  it("leaves out withdrawn moisture readings", async () => {
    await buildClientClaimPack("insp_1", "AU");
    expect(inspectionFindUnique.mock.calls[0][0].select.moistureReadings.where).toEqual({ invalidatedAt: null });
  });

  it("adds the communication record, with the fingerprint of what was sent", async () => {
    commsFindMany.mockResolvedValue([
      { id: "e1", kind: "INTRO_AND_AUTHORITY_SENT", channel: "EMAIL", actorKind: "system", actorUserId: null, summary: "Introduction and authority form emailed", contentSha256: "a".repeat(64), occurredAt: new Date("2026-12-10T00:00:00Z") },
      { id: "e2", kind: "AUTHORITY_FORM_SIGNED", channel: "PORTAL", actorKind: "client", actorUserId: null, summary: "Signed by Jo Citizen", contentSha256: null, occurredAt: new Date("2026-12-10T01:00:00Z") },
    ]);
    const pack = await buildClientClaimPack("insp_1", "AU");
    const zip = await JSZip.loadAsync(pack.buffer);
    const csv = await zip.file("communication-record.csv")!.async("string");
    expect(csv).toContain("Introduction and authority form sent");
    expect(csv).toContain("a".repeat(64));
    expect(csv).toContain("2026-12-10T01:00:00.000Z");
    expect(csv).toContain("Authority form signed");
  });

  it("reads the communication record for this job only", async () => {
    await buildClientClaimPack("insp_1", "AU");
    expect(commsFindMany.mock.calls[0][0].where).toEqual({ reportId: "rep_1" });
  });

  it("leaves the communication record out when there is none, and keeps the pack if it fails", async () => {
    let pack = await buildClientClaimPack("insp_1", "AU");
    let zip = await JSZip.loadAsync(pack.buffer);
    expect(zip.file("communication-record.csv")).toBeNull();
    commsFindMany.mockRejectedValueOnce(new Error("db down"));
    pack = await buildClientClaimPack("insp_1", "AU");
    zip = await JSZip.loadAsync(pack.buffer);
    expect(zip.file("report.pdf")).not.toBeNull();
    expect(pack.missing).toContain("The communication record could not be included.");
  });
});
