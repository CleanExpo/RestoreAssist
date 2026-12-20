// @vitest-environment jsdom
/**
 * RA-9200: the inbox says the team is caught up only when every active job was
 * checked. "Open the list" on the home page leads here, so the two must agree.
 */
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/dashboard/operations/completeness-inbox",
  useSearchParams: () => new URLSearchParams(),
}));

import CompletenessInboxPage from "../page";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const row = {
  inspectionId: "job",
  inspectionNumber: "N-1",
  propertyAddress: "27 Jacaranda Avenue",
  status: "CLASSIFIED",
  completionPercent: 20,
  blocking: ["s500"],
  daysIdle: 3,
};
const open = (body: unknown) => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(body)));
  render(<CompletenessInboxPage />);
};
const CAUGHT_UP = "Team is caught up";

describe("when the inbox may say all clear", () => {
  it("every active job checked, none with gaps", async () => {
    open({ data: [], checked: 8, totalActive: 8, skipped: 0 });
    expect(await screen.findByText(CAUGHT_UP)).toBeInTheDocument();
    expect(screen.queryByText(/^Checked/)).not.toBeInTheDocument();
  });

  it.each([
    ["jobs past the limit", { checked: 50, totalActive: 51, skipped: 0 }, /Checked 50 of 51 jobs\./],
    ["a job that could not be judged", { checked: 7, totalActive: 8, skipped: 1 }, /Checked 7 of 8 jobs\./],
  ])("not with %s", async (_why, coverage, said) => {
    open({ data: [], ...coverage });
    expect(await screen.findByText(said)).toBeInTheDocument();
    expect(screen.queryByText(CAUGHT_UP)).not.toBeInTheDocument();
  });

  it("says so too when some jobs are listed", async () => {
    open({ data: [row], checked: 50, totalActive: 51, skipped: 0 });
    expect(await screen.findByRole("article")).toBeInTheDocument();
    expect(screen.getByText(/Checked 50 of 51 jobs\./)).toBeInTheDocument();
  });

  it("a reply that does not say what was checked is a failed read", async () => {
    open({ data: [] });
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.queryByText(CAUGHT_UP)).not.toBeInTheDocument();
  });
});
