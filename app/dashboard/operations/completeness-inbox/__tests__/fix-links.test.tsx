// @vitest-environment jsdom
/**
 * RA-9200: the completeness inbox offers a fix only where a screen can make it.
 * Which items have one is decided in lib/dashboard/completeness-blocker-links.ts.
 */
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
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

async function jobWith(blocking: string[]) {
  const row = {
    inspectionId: "job",
    inspectionNumber: "N-1",
    propertyAddress: "27 Jacaranda Avenue",
    status: "CLASSIFIED",
    completionPercent: 20,
    blocking,
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
    daysIdle: 3,
  };
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ data: [row], checked: 1, totalActive: 1, skipped: 0 })));
  render(<CompletenessInboxPage />);
  const job = await screen.findByRole("article");
  const item = (label: string) =>
    within(job)
      .getAllByRole("listitem")
      .find((li) => li.textContent?.startsWith(label))!;
  const links = () =>
    within(job)
      .getAllByRole("link")
      .map((a) => [a.textContent?.trim(), a.getAttribute("href")]);
  return { item, links };
}

describe("fix links in the completeness inbox", () => {
  it("leads with the first item a screen can fix, and lists the rest without a dead link", async () => {
    const { item, links } = await jobWith(["client", "s500", "baseline"]);
    expect(item("Customer linked to job")).toBeInTheDocument();
    expect(
      within(item("Customer linked to job")).queryByRole("link"),
    ).not.toBeInTheDocument();
    const classify = [
      "Classify",
      "/dashboard/inspections/job?tab=classification",
    ];
    expect(
      links().filter(([, href]) => href !== "/dashboard/inspections/job"),
    ).toEqual([
      classify,
      classify,
      ["Add baseline", "/dashboard/inspections/job/field#readings"],
    ]);
  });

  it("offers only the job itself when nothing on the list can be fixed yet", async () => {
    const { item, links } = await jobWith(["client", "loss_date"]);
    expect(item("Date of loss")).toBeInTheDocument();
    expect(new Set(links().map(([, href]) => href))).toEqual(
      new Set(["/dashboard/inspections/job"]),
    );
    expect(links().filter(([text]) => text === "Open job")).toHaveLength(1);
  });
});
