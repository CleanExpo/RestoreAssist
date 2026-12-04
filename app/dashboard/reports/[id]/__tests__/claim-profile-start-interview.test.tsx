// @vitest-environment jsdom
/**
 * RA-8899 spec §23.7 and §24.6: the report page offers "Start Interview" only
 * for a claim type that has an interview. The interview flow offers water,
 * fire, mould and storm, so a Trauma / Biohazard report gets no button.
 *
 * The "IICRC Reviewer Prompts — BIOHAZARD" heading belongs to
 * InspectionReportViewer (via IicrcInclusionPanel) and already follows
 * hazardType on current code, so it is mocked out here; the button is the red
 * proof for this criterion.
 */
import "@testing-library/jest-dom/vitest";
import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const report: Record<string, unknown> = {};

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("next-auth/react", () => ({
  useSession: () => ({
    data: { user: { id: "owner-1" } },
    status: "authenticated",
  }),
}));
vi.mock("@/components/InspectionReportViewer", () => ({ default: () => null }));
vi.mock("@/components/reports/weakness-findings-panel", () => ({
  WeaknessFindingsPanel: () => null,
}));
vi.mock("@/components/claims/StartClaimProgressButton", () => ({
  StartClaimProgressButton: () => null,
}));

import ReportDetailPage from "../page";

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

describe("Start Interview follows the claim profile", () => {
  it("is shown for a Water report (positive control)", async () => {
    setReport({ hazardType: "Water" });
    await renderPage();
    expect(
      screen.getByRole("button", { name: /Start Interview/ }),
    ).toBeInTheDocument();
  });

  it("is hidden for a Biohazard report", async () => {
    setReport({ hazardType: "Biohazard" });
    await renderPage();
    expect(
      screen.queryByRole("button", { name: /Start Interview/ }),
    ).not.toBeInTheDocument();
  });

  // Amendment 3: an inspection stamp never decides the claim type, so a
  // legacy report with no hazardType keeps today's water interview.
  it("is shown when hazardType is empty even with a BIOHAZARD inspection stamp", async () => {
    setReport({
      hazardType: null,
      inspection: { id: "inspection-1", claimType: "BIOHAZARD" },
    });
    await renderPage();
    expect(
      screen.getByRole("button", { name: /Start Interview/ }),
    ).toBeInTheDocument();
  });

  // Amendment 4 (Codex round 2): the PDF button names the same standard as
  // the PDF, so a stamp cannot make a water report cite S540.
  it("names S500 on the PDF button for a Water report with a BIOHAZARD stamp", async () => {
    setReport({
      hazardType: "Water",
      inspection: { id: "inspection-1", claimType: "BIOHAZARD" },
    });
    await renderPage();
    const title =
      screen.getByRole("button", { name: /PDF Report/ }).getAttribute("title") ??
      "";
    expect(title).toContain("S500");
    expect(title).not.toContain("S540");
  });

  it("is shown for a legacy report with no claim type (water)", async () => {
    setReport({ hazardType: null });
    await renderPage();
    expect(
      screen.getByRole("button", { name: /Start Interview/ }),
    ).toBeInTheDocument();
  });
});
