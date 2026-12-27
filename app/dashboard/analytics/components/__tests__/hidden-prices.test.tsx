// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// A reader who may not see prices gets null for every amount. The cards show
// the counts and leave the money out: no crash, and no "$0" that isn't true.

import ActivityByDay from "../ActivityByDay";
import InsightsMovers from "../InsightsMovers";
import PeriodComparison from "../PeriodComparison";
import RevenueProjection from "../RevenueProjection";
import StatusPipeline from "../StatusPipeline";
import TopClientsTable from "../TopClientsTable";

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it.each([
  ["period comparison", "7", <PeriodComparison key="a" data={{
    current: { reports: 7, revenue: null }, previous: { reports: 2, revenue: null },
    changes: { reports: "+250%", revenue: null },
  }} />],
  ["report pipeline", "Draft: 7", <StatusPipeline key="b" data={[{ status: "DRAFT", count: 7, revenue: null }]} />],
  ["activity by day", "7", <ActivityByDay key="c" data={[{ day: "Mon", dayNumber: 1, reports: 7, revenue: null }]} />],
  ["top clients", "7", <TopClientsTable key="d" data={[{ name: "Client", reports: 7, revenue: null }]} />],
  ["top movers", "Client", <InsightsMovers key="e" slowestHazards={[]} fastestHazards={[]} topGrowingClients={[{
    name: "Client", currentRevenue: null, currentReports: 7, revenueChangePct: null, reportChangePct: 250,
  }]} />],
])("shows the %s without prices", (_name, shown, card) => {
  const { container } = render(card);
  expect(screen.getByText(shown)).toBeInTheDocument();
  expect(container.textContent).not.toMatch(/\$|NaN|null/);
});

it("says there isn't enough history instead of forecasting a stable $0", () => {
  render(<RevenueProjection historical={[]} projected={[{ date: "2026-12-28", revenue: 0, isProjected: true }]} />);
  expect(screen.getByText("Not enough historical data for projection")).toBeInTheDocument();
  expect(screen.queryByText("Stable")).not.toBeInTheDocument();
});
