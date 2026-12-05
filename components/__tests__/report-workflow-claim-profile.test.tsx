// @vitest-environment jsdom
/**
 * RA-8899 PR2 (Codex verdict, P1): a saved report reopened at
 * /dashboard/reports/new?reportId=<id> is resumed by ReportWorkflow, whose
 * stages (report depth, tier questions, generation) are all water-frame writer
 * paths. A claim type with no AI writers goes to its job page instead, from
 * every stage the saved data could resolve to. Water resumes as before.
 */
import "@testing-library/jest-dom/vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const replace = vi.fn();
const push = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace, push }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("next-auth/react", () => ({
  useSession: () => ({ data: { user: { id: "owner-1" } }, status: "authenticated" }),
}));

import ReportWorkflow from "@/components/ReportWorkflow";

let saved: Record<string, unknown> = {};

beforeEach(() => {
  replace.mockClear();
  push.mockClear();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubGlobal(
    "fetch",
    vi.fn().mockImplementation(async () => ({ ok: true, json: async () => ({ ...saved }) })),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Saved shapes that resolve to each resumable stage. */
const STAGES: Array<[string, Record<string, unknown>]> = [
  ["report generation (no depth chosen)", {}],
  ["tier 1 questions", { reportDepthLevel: "Enhanced" }],
  ["tier 2 questions", { reportDepthLevel: "Optimised", tier1Responses: "{}" }],
  ["report generation (basic)", { reportDepthLevel: "Basic" }],
];

describe("New Report resume follows the claim profile", () => {
  for (const [stage, fields] of STAGES) {
    it(`sends a Biohazard report to its job page from ${stage}`, async () => {
      saved = { id: "r1", hazardType: "Biohazard", ...fields };
      render(<ReportWorkflow reportId="r1" />);
      await waitFor(() => expect(replace).toHaveBeenCalledWith("/dashboard/reports/r1"));
      expect(screen.queryByRole("button", { name: /Generate/ })).not.toBeInTheDocument();
      expect(screen.queryByText(/Tier 1/)).not.toBeInTheDocument();
    });
  }

  it("resumes a Water report in the workflow (positive control)", async () => {
    saved = { id: "r1", hazardType: "Water" };
    render(<ReportWorkflow reportId="r1" />);
    expect(await screen.findByRole("button", { name: /Generate Basic Report/ })).toBeInTheDocument();
    expect(replace).not.toHaveBeenCalled();
  });
});
