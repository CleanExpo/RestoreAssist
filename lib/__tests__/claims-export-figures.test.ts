// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";

// The CSV and PDF say what isn't known, instead of stopping or printing $0.

const drawn = vi.hoisted(() => ({ text: "" }));
vi.mock("html2canvas", () => ({
  default: async (el: HTMLElement) => {
    drawn.text = el.textContent ?? "";
    return { width: 10, height: 10, toDataURL: () => "data:image/png;base64," };
  },
}));
vi.mock("jspdf", () => ({
  default: class {
    internal = { pageSize: { getWidth: () => 210, getHeight: () => 297 } };
    addImage() {}
    addPage() {}
    save() {}
  },
}));

import { summariseClaims, type ClaimResult } from "@/lib/claims/analysis-summary";
import { exportClaimsCSV, exportClaimsPDF } from "@/lib/claims-export";

const base = {
  missingElements: { iicrc: 0, ohs: 0, billing: 1, documentation: 0 },
  scores: { completeness: 80, compliance: 70, standardization: 60 },
};
const issues: ClaimResult["issues"] = [{
  category: "BILLING_ITEM", elementName: "Air mover", description: "", severity: "HIGH",
  isBillable: true, estimatedCost: null,
}];
const results = [
  { ...base, fileName: "job.pdf", fileId: "1", issues, estimatedMissingRevenue: null },
  { ...base, fileName: "broken.pdf", fileId: "2", issues: [], failed: true },
];
const worked = summariseClaims(results);
const summary = {
  ...worked,
  totalEstimatedMissingRevenue: null,
  topIssues: worked.topIssues.map((i) => ({ ...i, totalCost: null })),
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("exports without prices, with unknown scores and unread files named", async () => {
  // The page picture is a stand-in, so there is nothing to draw it onto.
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  let csv: Blob | undefined;
  vi.stubGlobal("URL", Object.assign(URL, {
    createObjectURL: (blob: Blob) => { csv = blob; return "blob:csv"; },
    revokeObjectURL: () => {},
  }));
  exportClaimsCSV(results, summary);
  await exportClaimsPDF(results, summary, "March jobs");
  const text = await new Promise<string>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.readAsText(csv!);
  });
  for (const output of [text, drawn.text]) {
    expect(output).toContain("Hidden");
    expect(output).toContain("Not recorded");
    expect(output).toContain("This file couldn't be analysed.");
    expect(output).not.toMatch(/\$|NaN|null/);
  }
});
