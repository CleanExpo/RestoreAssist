import { describe, expect, it, vi } from "vitest";

// The renderer module reads the database and draws the PDF; this file tests
// the archive, so the renderer is passed in and its module is not loaded.
vi.mock("@/lib/reports/render-report-pdf", () => ({
  MAX_REPORT_PDF_BYTES: 60 * 1024 * 1024,
}));

import {
  BULK_ZIP_CONCURRENCY,
  MAX_BULK_ZIP_PDF_BYTES,
  buildReportsZip,
  uniqueZipEntryName,
  type ZipReportRow,
} from "@/lib/reports/build-reports-zip";
import type { RenderReportPdfResult } from "@/lib/reports/render-report-pdf";
import { readZip } from "./read-zip";

const pdf = (text: string): RenderReportPdfResult => ({
  ok: true,
  bytes: new TextEncoder().encode(`%PDF ${text}`),
  reportNumber: null,
});

const row = (
  id: string,
  reportNumber: string | null = `R-${id}`,
  clientName: string | null = "Acme",
): ZipReportRow => ({ id, reportNumber, clientName });

const names = (zip: Buffer | null) => readZip(zip!).map((e) => e.name);

describe("uniqueZipEntryName (RA-8773 criterion 7)", () => {
  it("gives two reports with the same number and client different names", () => {
    const used = new Set<string>();
    expect(uniqueZipEntryName(used, row("a", "R-1", "Acme"))).toBe("R-1_Acme.pdf");
    expect(uniqueZipEntryName(used, row("b", "R-1", "Acme"))).toBe("R-1_Acme_2.pdf");
    expect(uniqueZipEntryName(used, row("c", "R-1", "Acme"))).toBe("R-1_Acme_3.pdf");
  });

  it("gives two reports with no number different names", () => {
    const used = new Set<string>();
    expect(uniqueZipEntryName(used, row("a", null, "Acme"))).toBe("report_Acme.pdf");
    expect(uniqueZipEntryName(used, row("b", null, "Acme"))).toBe("report_Acme_2.pdf");
    expect(uniqueZipEntryName(used, row("c", "  ", "Acme"))).toBe("report_Acme_3.pdf");
  });

  it("treats names that differ only by case as the same file", () => {
    const used = new Set<string>();
    expect(uniqueZipEntryName(used, row("a", "r-1", "ACME"))).toBe("r-1_ACME.pdf");
    expect(uniqueZipEntryName(used, row("b", "R-1", "acme"))).toBe("R-1_acme_2.pdf");
  });

  it("keeps a report number from becoming a folder path", () => {
    const used = new Set<string>();
    expect(uniqueZipEntryName(used, row("a", "../RPT 7/A", "O'Brien & Co"))).toBe(
      ".._RPT_7_A_O_Brien___Co.pdf",
    );
  });

  it("names a report with no client", () => {
    expect(uniqueZipEntryName(new Set(), row("a", "R-1", null))).toBe("R-1_client.pdf");
  });
});

describe("buildReportsZip (RA-8773)", () => {
  it("puts every PDF in the ZIP, with no missing list, when all succeed", async () => {
    const { zip, summary } = await buildReportsZip([row("1"), row("2")], {
      requested: 2,
      notAvailable: 0,
      render: async (id) => pdf(id),
    });
    const entries = readZip(zip!);
    expect(entries.map((e) => e.name)).toEqual(["R-1_Acme.pdf", "R-2_Acme.pdf"]);
    expect(entries[0].data.toString()).toBe("%PDF 1");
    expect(entries[1].data.toString()).toBe("%PDF 2");
    expect(summary).toEqual({ requested: 2, included: 2, failed: [], notAvailable: 0 });
  });

  it("criterion 4: a partial ZIP names what failed, in the summary and inside the ZIP", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { zip, summary } = await buildReportsZip(
      [row("1"), row("2"), row("3"), row("4")],
      {
        requested: 5,
        notAvailable: 1,
        render: async (id) => {
          if (id === "2") throw new Error("secret database detail");
          if (id === "3") return { ok: false, reason: "too-large", sizeBytes: 1 };
          if (id === "4") return { ok: false, reason: "not-found" };
          return pdf(id);
        },
      },
    );
    error.mockRestore();
    expect(summary).toEqual({
      requested: 5,
      included: 1,
      failed: [
        { label: "R-2 (Acme)", reason: "the PDF could not be generated" },
        {
          label: "R-3 (Acme)",
          reason: "the PDF is larger than 60 MB; reduce the number of embedded photos",
        },
        { label: "R-4 (Acme)", reason: "the report no longer exists" },
      ],
      notAvailable: 1,
    });
    const entries = readZip(zip!);
    expect(entries.map((e) => e.name)).toEqual(["R-1_Acme.pdf", "MISSING-REPORTS.txt"]);
    const text = entries[1].data.toString();
    expect(text).toContain("Reports asked for: 5");
    expect(text).toContain("PDFs in this ZIP: 1");
    expect(text).toContain("Missing: 4");
    expect(text).toContain("- R-2 (Acme): the PDF could not be generated");
    expect(text).toContain("- R-3 (Acme): the PDF is larger than 60 MB");
    expect(text).toContain("- R-4 (Acme): the report no longer exists");
    expect(text).toContain("- 1 report could not be found, or you do not have access to it.");
    // A raw error never reaches the person.
    expect(text).not.toContain("secret");
    expect(JSON.stringify(summary)).not.toContain("secret");
  });

  it("reports a ZIP with unavailable reports only as missing, without naming them", async () => {
    const { zip, summary } = await buildReportsZip([row("1")], {
      requested: 3,
      notAvailable: 2,
      render: async (id) => pdf(id),
    });
    expect(summary.failed).toEqual([]);
    const text = readZip(zip!)[1].data.toString();
    expect(text).toContain("- 2 reports could not be found, or you do not have access to them.");
  });

  it("returns no ZIP when no PDF could be made", async () => {
    const { zip, summary } = await buildReportsZip([row("1")], {
      requested: 1,
      notAvailable: 0,
      render: async () => ({ ok: false, reason: "not-found" }),
    });
    expect(zip).toBeNull();
    expect(summary.included).toBe(0);
    expect(summary.failed).toHaveLength(1);
  });

  it("criterion 5: 25 reports, never more than 2 rendered at a time", async () => {
    expect(BULK_ZIP_CONCURRENCY).toBe(2);
    let running = 0;
    let peak = 0;
    const rows = Array.from({ length: 25 }, (_, i) => row(String(i + 1)));
    const { zip, summary } = await buildReportsZip(rows, {
      requested: 25,
      notAvailable: 0,
      render: async (id) => {
        running++;
        peak = Math.max(peak, running);
        await new Promise((r) => setTimeout(r, 2));
        running--;
        return pdf(id);
      },
    });
    expect(peak).toBe(2);
    expect(summary.included).toBe(25);
    expect(names(zip)).toHaveLength(25);
    expect(new Set(names(zip)).size).toBe(25);
  });

  it("the ZIP keeps the order the reports were given in", async () => {
    const order: string[] = [];
    const rows = [row("1"), row("2"), row("3")];
    const { zip } = await buildReportsZip(rows, {
      requested: 3,
      notAvailable: 0,
      render: async (id) => {
        order.push(`render ${id}`);
        return pdf(id);
      },
    });
    expect(order).toEqual(["render 1", "render 2", "render 3"]);
    expect(names(zip)).toEqual(["R-1_Acme.pdf", "R-2_Acme.pdf", "R-3_Acme.pdf"]);
  });

  it("criterion 6: past the stated total size, no more are rendered and the rest are named", async () => {
    expect(MAX_BULK_ZIP_PDF_BYTES).toBe(200 * 1024 * 1024);
    const rendered: string[] = [];
    const big = (id: string): RenderReportPdfResult => ({
      ok: true,
      bytes: new Uint8Array(512 * 1024),
      reportNumber: `R-${id}`,
    });
    const rows = ["1", "2", "3", "4", "5", "6"].map((id) => row(id));
    const { zip, summary } = await buildReportsZip(rows, {
      requested: 6,
      notAvailable: 0,
      maxTotalBytes: 1024 * 1024 + 1300, // room for two 512 KB PDFs, not three
      render: async (id) => {
        rendered.push(id);
        return big(id);
      },
    });
    // The third does not fit; the pair it was rendered with is the last pair.
    expect(rendered).toEqual(["1", "2", "3", "4"]);
    expect(summary.included).toBe(2);
    expect(summary.failed.map((f) => f.label)).toEqual([
      "R-3 (Acme)",
      "R-4 (Acme)",
      "R-5 (Acme)",
      "R-6 (Acme)",
    ]);
    for (const f of summary.failed) {
      expect(f.reason).toContain("the PDFs in one ZIP may total 1 MB");
    }
    expect(names(zip)).toEqual(["R-1_Acme.pdf", "R-2_Acme.pdf", "MISSING-REPORTS.txt"]);
  });

  it("criterion 7: same number and client, and no number, all end up in the ZIP", async () => {
    const rows = [
      row("1", "R-1", "Acme"),
      row("2", "R-1", "Acme"),
      row("3", null, "Acme"),
      row("4", null, "Acme"),
    ];
    const { zip, summary } = await buildReportsZip(rows, {
      requested: 4,
      notAvailable: 0,
      render: async (id) => pdf(id),
    });
    expect(summary.included).toBe(4);
    const entries = readZip(zip!);
    expect(entries.map((e) => e.name)).toEqual([
      "R-1_Acme.pdf",
      "R-1_Acme_2.pdf",
      "report_Acme.pdf",
      "report_Acme_2.pdf",
    ]);
    expect(entries.map((e) => e.data.toString())).toEqual([
      "%PDF 1",
      "%PDF 2",
      "%PDF 3",
      "%PDF 4",
    ]);
  });
});
