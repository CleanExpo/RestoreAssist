// @vitest-environment jsdom
/**
 * RA-9004: the observations list sits in the same place in the printed report
 * as on the report screen: after the instructions, just above the Executive
 * Summary, not inside it.
 */
import React from "react";
import { render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import RestorationInspectionReportViewer from "@/components/RestorationInspectionReportViewer";
import { buildStructuredBasicReport } from "@/lib/reports/build-structured-report";
import { structuredReportToText } from "@/lib/reports/structured-report-text";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));

const report = buildStructuredBasicReport({
  report: {
    id: "r1",
    reportNumber: "R-1",
    clientName: "Jordan Example",
    propertyAddress: "12 Smith St",
    estimatedDryingDuration: 4,
    buildingAge: "1950",
    reportInstructions: "Inspect for the insurer.",
  },
  analysis: { waterSource: "Burst flexi hose" },
  stateInfo: null,
  equipmentSelection: [],
  pricingConfig: {},
  inspectionData: {
    moistureReadings: [{ location: "Kitchen", moistureLevel: 22 }],
  },
} as Parameters<typeof buildStructuredBasicReport>[0]);

const HEADING = "The Following Observations are noted:";
const OBSERVATION = "Estimated restoration duration: 4 days";

describe("RA-9004 observations sit just above the Executive Summary", () => {
  it("control: the screen shows them before the Executive Summary", () => {
    const { container } = render(
      React.createElement(RestorationInspectionReportViewer, { data: report }),
    );
    const screen = container.textContent ?? "";
    expect(screen.indexOf(HEADING)).toBeGreaterThan(-1);
    expect(screen.indexOf(OBSERVATION)).toBeGreaterThan(screen.indexOf(HEADING));
    expect(screen.indexOf("Executive Summary")).toBeGreaterThan(
      screen.indexOf(OBSERVATION),
    );
  });

  it("the printed text has the same order", () => {
    const lines = (structuredReportToText(report) as string).split("\n");
    const at = (line: string) => lines.indexOf(line);
    const instructions = lines.findIndex((l) => l.startsWith("Instructions:"));
    const heading = at(`### ${HEADING}`);
    const summary = at("## Executive Summary");

    expect(instructions).toBeGreaterThan(-1);
    expect(heading).toBeGreaterThan(instructions);
    expect(summary).toBeGreaterThan(heading);
    // Between the heading and the summary: the observations and nothing else.
    const between = lines.slice(heading + 1, summary);
    expect(between).toContain(`- ${OBSERVATION}`);
    expect(between.every((l) => l.startsWith("- "))).toBe(true);
  });

  it("the Executive Summary no longer holds them, and none is lost", () => {
    const out = structuredReportToText(report) as string;
    const summary = out.split("## Executive Summary\n")[1].split("\n## ")[0];
    expect(summary).not.toContain("observations are noted");
    expect(summary).not.toContain(OBSERVATION);
    expect(out.split(`- ${OBSERVATION}`).length).toBe(2);
  });
});
