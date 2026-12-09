import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * RA-9025: every document that draws a tenant logo goes through the one logo
 * loader. Two properties, checked on each renderer:
 *
 * 1. A logo host that accepts the request and never answers must not hold the
 *    document open. Before this change the report, invoice, authority form,
 *    assessment and forensic renderers waited forever.
 * 2. A blocked address is never fetched. Before this change the invoice had no
 *    guard at all, and the authority form allowed plain http.
 *
 * The SSRF guard is replaced with a stand-in that allows any URL except ones
 * containing "blocked" or starting with "http:", so the test needs no DNS.
 */

const guard = vi.hoisted(() => ({
  isSafePublicHttpsUrl: vi.fn(
    async (url: string) => url.startsWith("https://") && !url.includes("blocked"),
  ),
}));
vi.mock("@/lib/security/safe-external-url", () => guard);

const db = vi.hoisted(() => ({
  organization: { update: vi.fn(async () => ({})) },
  hydrationJob: { update: vi.fn(async () => ({})) },
}));
vi.mock("@/lib/prisma", () => ({ prisma: db }));
vi.mock("@/lib/branding/scrape", () => ({
  scrapeWebsite: vi.fn(async () => ({
    ok: true,
    data: { logoUrl: (globalThis as { __logoUrl?: string }).__logoUrl ?? null },
  })),
}));
vi.mock("@/lib/branding/extract-colors", () => ({
  extractColors: vi.fn(async () => ({ primary: "#112233", accent: "#445566" })),
}));

import { generateIICRCReportPDF } from "@/lib/generate-iicrc-report-pdf";
import { generateInvoicePDF } from "@/lib/invoices/pdf-generator";
import { generateAuthorityFormPDF } from "@/lib/generate-authority-form-pdf";
import { generateAssessmentReportPDF } from "@/lib/generate-assessment-report-pdf";
import { generateForensicReportPDF } from "@/lib/generate-forensic-report-pdf";
import { generateSketchPdf } from "@/lib/generate-sketch-pdf";
import { runWebsiteJob } from "@/lib/setup/jobs";

const PNG_1PX_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

type Render = (logoUrl: string) => Promise<unknown>;

const renderers: Array<[string, Render]> = [
  [
    "inspection report",
    (logoUrl) =>
      generateIICRCReportPDF({ id: "ra9025" }, { theme: { logoUrl, primaryColor: "1C2E47" } }),
  ],
  [
    "invoice",
    (logoUrl) =>
      generateInvoicePDF({
        invoice: {
          id: "inv_9025",
          invoiceNumber: "INV-9025",
          status: "SENT",
          invoiceDate: new Date("2026-12-09T00:00:00Z"),
          dueDate: new Date("2026-12-23T00:00:00Z"),
          customerName: "Test Customer",
          customerEmail: "customer@example.com",
          subtotalExGST: 100,
          gstAmount: 10,
          totalIncGST: 110,
          amountPaid: 0,
          amountDue: 110,
        },
        lineItems: [],
        businessInfo: { businessName: "Test Co", businessLogo: logoUrl },
      } as Parameters<typeof generateInvoicePDF>[0]),
  ],
  [
    "authority form",
    (logoUrl) =>
      generateAuthorityFormPDF({
        companyName: "Test Co",
        companyLogo: logoUrl,
        clientName: "Test Client",
        clientAddress: "1 Test Street",
        formName: "Authority to Commence Work",
        authorityDescription: "Test authority",
        date: new Date("2026-12-09T00:00:00Z"),
        signatures: [],
      }),
  ],
  [
    "assessment report",
    (logoUrl) =>
      generateAssessmentReportPDF({
        report: { id: "ra9025", reportNumber: "R-9025" },
        analysis: {},
        tier1: {},
        tier2: {},
        tier3: {},
        stateInfo: {},
        businessInfo: { businessName: "Test Co", businessLogo: logoUrl },
      } as never),
  ],
  [
    "forensic report",
    (logoUrl) =>
      generateForensicReportPDF({
        report: { reportNumber: "R-9025" },
        analysis: {},
        tier1: {},
        tier2: {},
        tier3: {},
        stateInfo: {},
        businessInfo: { businessName: "Test Co", businessLogo: logoUrl },
      } as never),
  ],
  [
    "floor plan",
    (logoUrl) =>
      generateSketchPdf({
        floors: [{ label: "Ground", pngDataUrl: PNG_1PX_DATA_URL }],
        branding: { businessName: "Test Co", businessLogo: logoUrl },
      }),
  ],
];

/** A fetch that never answers, but rejects when its signal aborts. */
const hangingFetch = vi.fn(
  (_url: RequestInfo | URL, init?: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    }),
);

beforeEach(() => {
  hangingFetch.mockClear();
  vi.stubGlobal("fetch", hangingFetch);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (globalThis as { __logoUrl?: string }).__logoUrl;
});

describe("RA-9025 a logo host that never answers does not hold the document", () => {
  it.each(renderers)("%s finishes without the logo", async (_name, render) => {
    const started = Date.now();
    const out = await render("https://slow-logo.example/logo.png");
    expect(out).toBeInstanceOf(Uint8Array);
    expect(hangingFetch).toHaveBeenCalledTimes(1);
    expect(Date.now() - started).toBeLessThan(8000);
  }, 12_000);

  it("setup website job finishes and saves the organisation without colours", async () => {
    (globalThis as { __logoUrl?: string }).__logoUrl = "https://slow-logo.example/logo.png";
    await runWebsiteJob("org-9025", "https://example.com");
    expect(hangingFetch).toHaveBeenCalledTimes(1);
    expect(db.organization.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ primaryColor: null, accentColor: null }),
      }),
    );
  }, 12_000);
});

describe("RA-9025 a blocked logo address is never fetched", () => {
  it.each(renderers)("%s skips a blocked https address", async (_name, render) => {
    const out = await render("https://blocked.internal/logo.png");
    expect(out).toBeInstanceOf(Uint8Array);
    expect(hangingFetch).not.toHaveBeenCalled();
  }, 12_000);

  it.each(renderers)("%s skips a plain http address", async (_name, render) => {
    const out = await render("http://cdn.example.com/logo.png");
    expect(out).toBeInstanceOf(Uint8Array);
    expect(hangingFetch).not.toHaveBeenCalled();
  }, 12_000);

  it("setup website job skips a blocked logo address", async () => {
    (globalThis as { __logoUrl?: string }).__logoUrl = "https://blocked.internal/logo.png";
    await runWebsiteJob("org-9025", "https://example.com");
    expect(hangingFetch).not.toHaveBeenCalled();
  });
});
