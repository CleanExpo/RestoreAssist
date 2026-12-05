// @vitest-environment jsdom
/**
 * RA-8899 PR2 (Codex discovery and verdict): after a Trauma / Biohazard save the
 * wizard opens this page. Every writer control on it (the Inspection Report,
 * Scope of Works and Cost Estimation viewers, the weakness check and the
 * client summary) calls a writer that refuses a profile whose aiWriters is
 * "unavailable". Each control asks claimWritersNotice() itself, so this test
 * renders the real viewers, not stand-ins. Water keeps every control.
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
  vi.spyOn(console, "log").mockImplementation(() => {});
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

const TABS: Array<[RegExp, RegExp]> = [
  [/Inspection Report/, /Generate Basic Report/],
  [/Scope of Works/, /Generate Scope of Works/],
  [/Cost Estimation/, /Generate Cost Estimation/],
];

describe("report page writer controls follow the claim profile", () => {
  it("offers every writer for a Water report (positive control)", async () => {
    setReport({ hazardType: "Water" });
    await renderPage();
    expect(screen.getByRole("button", { name: /Run weakness check/ })).toBeInTheDocument();
    for (const [tab, generate] of TABS) {
      await openTab(tab);
      expect(await screen.findByRole("button", { name: generate })).toBeInTheDocument();
    }
    expect(screen.queryByText(NOTICE)).not.toBeInTheDocument();
  });

  it("offers no writer anywhere on the page for a Biohazard report", async () => {
    setReport({ hazardType: "Biohazard" });
    await renderPage();
    expect(screen.queryByRole("button", { name: /weakness check/ })).not.toBeInTheDocument();
    for (const [tab, generate] of TABS) {
      await openTab(tab);
      expect(await screen.findAllByText(NOTICE)).not.toHaveLength(0);
      expect(screen.queryByRole("button", { name: generate })).not.toBeInTheDocument();
    }
  });

  // An inspection stamp never decides the claim type (spec §25).
  it("keeps every writer for a Water report with a BIOHAZARD inspection stamp", async () => {
    setReport({
      hazardType: "Water",
      inspection: { id: "inspection-1", claimType: "BIOHAZARD" },
    });
    await renderPage();
    for (const [tab, generate] of TABS) {
      await openTab(tab);
      expect(await screen.findByRole("button", { name: generate })).toBeInTheDocument();
    }
  });
});
