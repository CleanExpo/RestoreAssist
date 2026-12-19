// @vitest-environment jsdom
/**
 * RA-8772 criterion 4. `export-html/before.json` was recorded by running these
 * same inputs on 67fdfa86a, the code before the change. Plain text must give
 * the same HTML. Do not re-record it to make this pass.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { capture } from "./export-html/capture";
import * as inputs from "./export-html/sample-inputs";

vi.mock("jspdf", async () => ({
  default: (await import("./export-html/capture")).JsPdfMock,
}));
vi.mock("html2canvas", async () => ({
  default: (await import("./export-html/capture")).html2canvasMock,
}));

import { exportClaimsPDF } from "@/lib/claims-export";
import { exportInspectionPdf } from "@/lib/pdf-export";

const CASES: Record<string, () => Promise<void>> = {
  job: () => exportInspectionPdf(inputs.SAMPLE_JOB),
  jobBare: () => exportInspectionPdf(inputs.SAMPLE_JOB_BARE),
  jobZero: () => exportInspectionPdf(inputs.SAMPLE_JOB_ZERO),
  claims: () =>
    exportClaimsPDF(inputs.SAMPLE_CLAIM_RESULTS, inputs.SAMPLE_CLAIM_SUMMARY, "November claims"),
  claimsBare: () => exportClaimsPDF([], inputs.SAMPLE_CLAIM_SUMMARY_BARE),
};

const before: Record<string, string> = JSON.parse(
  readFileSync(resolve(process.cwd(), "lib/__tests__/export-html/before.json"), "utf8"),
);

describe("plain export output is unchanged (RA-8772)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(inputs.FIXED_NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("has a record for every case", () => {
    expect(Object.keys(before).sort()).toEqual(Object.keys(CASES).sort());
    for (const html of Object.values(before)) expect(html.length).toBeGreaterThan(500);
  });

  it.each(Object.keys(CASES))("%s", async (name) => {
    expect((await capture(CASES[name])).innerHTML).toBe(before[name]);
  });
});
