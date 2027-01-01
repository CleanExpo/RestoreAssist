// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// What a reader sees of an analysis: real zeros, unknown scores, files that
// couldn't be read, and no prices where they may not see them.

const exportClaimsPDF = vi.hoisted(() => vi.fn());
vi.mock("next-auth/react", () => ({ useSession: () => ({ data: null }) }));
vi.mock("@/lib/claims-export", () => ({ exportClaimsCSV: vi.fn(), exportClaimsPDF }));
vi.mock("@/components/claims/GoogleDriveFolderPicker", () => ({ GoogleDriveFolderPicker: () => null }));

import { summariseClaims, type ClaimResult } from "@/lib/claims/analysis-summary";
import ClaimsAnalysisPage from "../page";

const result = (fileName: string, over: Partial<ClaimResult> = {}) => ({
  fileName,
  fileId: fileName,
  issues: [],
  missingElements: { iicrc: 1, ohs: 0, billing: 0, documentation: 0 },
  scores: { completeness: 80, compliance: 70, standardization: 60 },
  ...over,
});

function saved(results: ReturnType<typeof result>[], summary = {}) {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
    batch: { folderName: "March jobs" }, results, summary: { ...summariseClaims(results), ...summary },
  }))));
}

const openTab = (name: string) => fireEvent.mouseDown(screen.getByRole("tab", { name }), { button: 0 });

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("shows a score of 0, and says how many reports have a scope score", async () => {
  saved([
    result("new.pdf", { scores: { completeness: 0, compliance: 0, standardization: 0, scopeAccuracy: 0, billingAccuracy: 0 } }),
    result("old.pdf"),
  ]);
  render(<ClaimsAnalysisPage />);
  expect(await screen.findByText(/Scope Accuracy: 1 of 2 reports have a score/)).toBeInTheDocument();
  openTab("Individual analyses");
  await screen.findByText("new.pdf");
  // Five real zeros on one report; scope and billing unknown on the other.
  expect(screen.getAllByText("0%")).toHaveLength(5);
  expect(screen.getAllByText("—")).toHaveLength(2);
});

it("says which file couldn't be analysed", async () => {
  saved([result("good.pdf"), result("broken.pdf", { failed: true })]);
  render(<ClaimsAnalysisPage />);
  expect(await screen.findByText("1 more couldn't be analysed")).toBeInTheDocument();
  openTab("Individual analyses");
  expect(await screen.findByText(/This file couldn't be analysed/)).toBeInTheDocument();
});

it("shows the page to a reader who may not see prices", async () => {
  const issues: ClaimResult["issues"] = [{
    category: "BILLING_ITEM", elementName: "Air mover", description: "", severity: "HIGH",
    isBillable: true, estimatedCost: null,
  }];
  const results = [result("job.pdf", { issues, estimatedMissingRevenue: null })];
  saved(results, { totalEstimatedMissingRevenue: null });
  render(<ClaimsAnalysisPage />);
  expect(await screen.findByText("Hidden")).toBeInTheDocument();
});

it("names the PDF after the folder that was analysed", async () => {
  saved([result("job.pdf")]);
  render(<ClaimsAnalysisPage />);
  fireEvent.keyDown(await screen.findByRole("button", { name: /Export/ }), { key: "Enter" });
  fireEvent.click(await screen.findByText("Download PDF"));
  await waitFor(() => expect(exportClaimsPDF).toHaveBeenCalled());
  expect(exportClaimsPDF.mock.calls[0][2]).toBe("March jobs");
});
