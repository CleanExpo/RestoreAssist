// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { render, screen } from "@testing-library/react";
import { describe, it, expect } from "vitest";
import AssessmentResultDisplay, {
  type GenerateResultPayload,
} from "../AssessmentResultDisplay";

// RA-8675 — a technician's answer from the generate route has no estimate
// (the server withholds it). The screen must still show the report and the
// scope, show no price, and offer no link to the priced PDF.

const base: Omit<GenerateResultPayload, "estimate"> = {
  assessmentGenerationId: "ag_1",
  report: {
    sections: [{ heading: "Findings", body: "Category 2 water loss." }],
  },
  scope: {
    items: [
      {
        description: "Install dehumidifier",
        category: "EQUIPMENT",
        quantity: 2,
        unit: "units",
        iicrcRef: "S500 12.3",
      },
    ],
  },
  citations: [],
  meta: {
    domain: "WATER",
    generatedAt: "2026-11-28T00:00:00.000Z",
    modelUsed: null,
    latencyMs: 5,
    costEstimateUsd: null,
    workspaceId: null,
  },
} as Omit<GenerateResultPayload, "estimate">;

const priced: GenerateResultPayload = {
  ...base,
  estimate: {
    lines: [
      {
        description: "Dehumidifier hire",
        category: "EQUIPMENT",
        quantity: 2,
        unit: "day",
        rate: 55,
        lineTotalExGst: 110,
        gstAmount: 11,
        lineTotalIncGst: 121,
      },
    ],
    totals: {
      subtotalExGst: 110,
      gstTotal: 11,
      totalIncGst: 121,
      gstRate: 0.1,
      currency: "AUD",
    },
  },
} as GenerateResultPayload;

describe("AssessmentResultDisplay with a withheld estimate (RA-8675)", () => {
  it("shows the report and scope, no price, and no PDF link", () => {
    const { container } = render(
      <AssessmentResultDisplay
        result={{ ...base, estimate: null }}
        inspectionId="i1"
        domain="WATER"
      />,
    );
    expect(screen.getByText("Findings")).toBeInTheDocument();
    expect(screen.getByText("Install dehumidifier")).toBeInTheDocument();
    expect(
      screen.getByText("Only an owner or manager can see prices."),
    ).toBeInTheDocument();
    expect(container.textContent).not.toContain("$");
    expect(container.textContent).not.toContain("Estimate (");
    expect(screen.queryByText(/Download PDF/)).not.toBeInTheDocument();
    expect(screen.getByText(/Download JSON/)).toBeInTheDocument();
  });

  it("positive control: a priced estimate still shows its total and the PDF link", () => {
    const { container } = render(
      <AssessmentResultDisplay result={priced} inspectionId="i1" domain="WATER" />,
    );
    expect(container.textContent).toContain("total 121.00");
    expect(container.textContent).toContain("$55.00");
    expect(screen.getByText(/Download PDF/)).toBeInTheDocument();
    expect(
      screen.queryByText("Only an owner or manager can see prices."),
    ).not.toBeInTheDocument();
  });
});
