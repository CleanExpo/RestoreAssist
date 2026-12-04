// @vitest-environment jsdom
/**
 * RA-8899 PR2 (Codex discovery, P1): after a Trauma / Biohazard save the wizard
 * opens this page. Its Inspection Report, Scope of Works and Cost Estimation
 * tabs hold the AI generate panels, and every one of those writers refuses a
 * profile whose aiWriters is "unavailable". The page shows a plain notice in
 * those tabs instead of panels whose buttons can only fail. Water keeps them.
 */
import "@testing-library/jest-dom/vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const report: Record<string, unknown> = {};

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("next-auth/react", () => ({
  useSession: () => ({
    data: { user: { id: "owner-1" } },
    status: "authenticated",
  }),
}));
vi.mock("@/components/InspectionReportViewer", () => ({
  default: () => <div>inspection generate panel</div>,
}));
vi.mock("@/components/ScopeOfWorksViewer", () => ({
  default: () => <div>scope generate panel</div>,
}));
vi.mock("@/components/CostEstimationViewer", () => ({
  default: () => <div>cost generate panel</div>,
}));
vi.mock("@/components/reports/weakness-findings-panel", () => ({
  WeaknessFindingsPanel: () => null,
}));
vi.mock("@/components/claims/StartClaimProgressButton", () => ({
  StartClaimProgressButton: () => null,
}));

import ReportDetailPage from "../page";

const NOTICE =
  "Report types and AI writers are not available for Trauma / Biohazard jobs yet. The job is saved.";

function setReport(fields: Record<string, unknown>) {
  for (const key of Object.keys(report)) delete report[key];
  Object.assign(report, {
    id: "report-1",
    userId: "owner-1",
    reportNumber: "RPT-1",
    propertyAddress: "1 Example St",
    status: "DRAFT",
    inspection: null,
    ...fields,
  });
}

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal(
    "fetch",
    vi.fn().mockImplementation(async () => ({
      ok: true,
      json: async () => ({ ...report }),
    })),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function renderPage() {
  render(<ReportDetailPage params={Promise.resolve({ id: "report-1" })} />);
  await screen.findByText("RPT-1");
}

async function openTab(name: RegExp) {
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name }));
  });
}

const TABS: Array<[RegExp, string]> = [
  [/Inspection Report/, "inspection generate panel"],
  [/Scope of Works/, "scope generate panel"],
  [/Cost Estimation/, "cost generate panel"],
];

describe("report page writer tabs follow the claim profile", () => {
  it("shows every generate panel for a Water report (positive control)", async () => {
    setReport({ hazardType: "Water" });
    await renderPage();
    for (const [tab, panel] of TABS) {
      await openTab(tab);
      expect(screen.getByText(panel)).toBeInTheDocument();
    }
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });

  it("shows the notice and no generate panel in any writer tab for a Biohazard report", async () => {
    setReport({ hazardType: "Biohazard" });
    await renderPage();
    for (const [tab, panel] of TABS) {
      await openTab(tab);
      expect(screen.queryByText(panel)).not.toBeInTheDocument();
      expect(screen.getByText(NOTICE)).toBeInTheDocument();
    }
  });

  // An inspection stamp never decides the claim type (spec §25).
  it("keeps the generate panels for a Water report with a BIOHAZARD inspection stamp", async () => {
    setReport({
      hazardType: "Water",
      inspection: { id: "inspection-1", claimType: "BIOHAZARD" },
    });
    await renderPage();
    for (const [tab, panel] of TABS) {
      await openTab(tab);
      expect(screen.getByText(panel)).toBeInTheDocument();
    }
  });
});
