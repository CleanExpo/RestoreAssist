// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Charts measure the page, which has no size here.
vi.mock("recharts", async (original) => ({
  ...(await original<typeof import("recharts")>()),
  ResponsiveContainer: ({ children }: { children: ReactElement<object> }) =>
    cloneElement(children, { width: 600, height: 300 } as object),
}));

// A reader who may not see prices gets null for every amount. The cards show
// the counts and leave the money out: no crash, and no "$0" that isn't true.

import { cloneElement, type ReactElement } from "react";
import ActivityByDay from "../ActivityByDay";
import CompletionMetrics from "../CompletionMetrics";
import InsightsMovers from "../InsightsMovers";
import KPICards from "../KPICards";
import MonthlyVolumeChart from "../MonthlyVolumeChart";
import PeriodComparison from "../PeriodComparison";
import RevenueChart from "../RevenueChart";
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
  ["trend chart", "Report Trend", <RevenueChart key="f" data={[{ date: "1 Dec", reports: 7, revenue: null }]} />],
])("shows the %s without prices", (_name, shown, card) => {
  const { container } = render(card);
  expect(screen.getByText(shown)).toBeInTheDocument();
  expect(container.textContent).not.toMatch(/\$|NaN|null/);
});

it("adds clients' revenue up to the cent, credits included", () => {
  render(<TopClientsTable data={[
    { name: "First", reports: 2, revenue: 1000.45 }, { name: "Second", reports: 1, revenue: -200.2 },
  ]} />);
  expect(screen.getByText("$800.25")).toBeInTheDocument();
  expect(screen.getByText("$500.23")).toBeInTheDocument(); // First's average, a report
  expect(screen.getAllByText("-$200.20")).toHaveLength(2);
});

it("shows no change as neither good nor bad", () => {
  const same = { value: 1, formatted: "$1", change: "0%" };
  render(<KPICards data={{ totalReports: same, totalRevenue: same, avgReportValue: same, avgCompletion: { ...same, value: "1" } }} />);
  for (const change of screen.getAllByText("0%")) expect(change).toHaveClass("text-muted-foreground");
});

it("shows no time, and no zero, while nothing is finished", () => {
  const { container } = render(<CompletionMetrics byHazardType={[]} timeSeries={[]} trend="stable" overall={{
    avgDays: null, medianDays: null, p95Days: null, totalReports: 2, completedReports: 0, completionRate: 0,
  }} />);
  expect(screen.getAllByText("—")).toHaveLength(3);
  expect(container.textContent).not.toContain("0.0");
});

it("shows the forecast totals it was given, not the rounded days added up", () => {
  const day = (date: string) => ({ date, revenue: 10, isProjected: true });
  render(<RevenueProjection historical={[day("2026-12-26"), day("2026-12-27")]} observedDays={2} projected={[day("2026-12-28")]}
    totals={{ days30: 312, days60: 624, days90: 1936 }} />);
  for (const shown of ["$312", "$624", "$1,936"]) expect(screen.getByText(shown)).toBeInTheDocument();
});

it("calls a client with nothing before new, and gives no percentage", () => {
  render(<InsightsMovers slowestHazards={[]} fastestHazards={[]} topGrowingClients={[
    { name: "A", currentRevenue: 1, currentReports: 1, revenueChangePct: 100, reportChangePct: 100, isNew: true },
  ]} />);
  expect(screen.getByText("New")).toBeInTheDocument();
  expect(screen.queryByText("+100%")).not.toBeInTheDocument();
});

it("says there isn't enough history instead of forecasting a stable $0", () => {
  render(<RevenueProjection historical={[]} observedDays={0} projected={[{ date: "2026-12-28", revenue: 0, isProjected: true }]} totals={{ days30: 0, days60: 0, days90: 0 }} />);
  expect(screen.getByText("Not enough historical data for projection")).toBeInTheDocument();
  expect(screen.queryByText("Stable")).not.toBeInTheDocument();
});

it("calls the clients with the most reports that, when prices are hidden", () => {
  render(<TopClientsTable data={[{ name: "A", reports: 1, revenue: null }, { name: "B", reports: 4, revenue: null }]} />);
  expect(screen.getByText("Top Clients by Reports")).toBeInTheDocument();
  expect(screen.queryByText(/revenue|avg value/i)).not.toBeInTheDocument();
  expect(screen.getAllByRole("row")[1]).toHaveTextContent("B");
});

it("shows small growth as small, not as none, and how many jobs a time is from", () => {
  const client = (name: string, revenueChangePct: number | null) => ({
    name, currentRevenue: 1, currentReports: 1, revenueChangePct, reportChangePct: 50,
  });
  render(<InsightsMovers
    topGrowingClients={[client("A", 0.4), client("B", 0.02), client("C", null)]}
    slowestHazards={[{ hazard: "Fire", avgHours: 90, count: 1 }]}
    fastestHazards={[{ hazard: "Water", avgHours: 5, count: 2 }]}
  />);
  for (const shown of ["+0.4%", "+<0.1%", "+50% reports", "(1 job)", "(2 jobs)"]) {
    expect(screen.getByText(shown)).toBeInTheDocument();
  }
});

it("shows $25 as $25, not as nothing", () => {
  render(<PeriodComparison data={{
    current: { reports: 1, revenue: 25 }, previous: { reports: 1, revenue: 1200 },
    changes: { reports: "0%", revenue: "-97.9%" },
  }} />);
  expect(screen.getByText("$25")).toBeInTheDocument();
  expect(screen.getByText("$1.2K")).toBeInTheDocument();
  render(<StatusPipeline data={[{ status: "DRAFT", count: 1, revenue: 25 }]} />);
  expect(document.body.textContent).toContain("· $25");
});

it("forecasts nothing from a single day, though the other 89 are there as $0", () => {
  const historical = Array.from({ length: 90 }, (_, i) => ({ date: `day ${i}`, revenue: i === 4 ? 500 : 0 }));
  const forecast = (observedDays: number) => (
    <RevenueProjection historical={historical} observedDays={observedDays} projected={[]} totals={{ days30: 1, days60: 2, days90: 3 }} />
  );
  const { rerender } = render(forecast(1));
  expect(screen.getByText("Not enough historical data for projection")).toBeInTheDocument();
  rerender(forecast(2));
  expect(screen.queryByText("Not enough historical data for projection")).not.toBeInTheDocument();
});

it("shows a month's revenue as dollars when it is pointed at", async () => {
  const month = (monthLabel: string) => ({ month: monthLabel, monthLabel, reports: 2, revenue: 1200, completed: 1, pending: 1 });
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
    monthlyData: [month("Nov 2026"), month("Dec 2026")],
    summary: {
      totalReports: 4, totalRevenue: 2400, avgMonthlyReports: 2, avgMonthlyRevenue: 1200, growthRate: 0,
      bestMonth: null, worstMonth: null, ytd: { reports: 4, revenue: 2400 },
    },
  }))));
  const { container } = render(<MonthlyVolumeChart />);
  fireEvent.click(await screen.findByRole("button", { name: "Revenue" }));
  fireEvent.mouseMove(container.querySelector(".recharts-wrapper")!, { clientX: 300, clientY: 120 });
  await waitFor(() => expect(container.querySelector(".recharts-tooltip-wrapper")!.textContent).toMatch(/Revenue\s*:\s*\$1,200/));
});
