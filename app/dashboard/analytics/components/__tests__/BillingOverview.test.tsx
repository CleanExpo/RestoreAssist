// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import BillingOverview from "../BillingOverview";

const DATA = {
  mrr: { total: 198, monthly: 99, yearly: 99, formatted: "$198.00" },
  committed: { count: 2, monthly: 198 },
  arr: { total: 2376, formatted: "$2,376.00" },
  subscriptions: {
    active: 7, trial: 1, canceled: 1, expired: 1, pastDue: 0, total: 10,
    byPlan: { monthly: 1, yearly: 1, other: 3 },
  },
  metrics: { conversionRate: 50, churnRate: 10, trialsExpiringSoon: 0, canceledLast30Days: 4, undatedSubscribers: 1 },
  addonRevenue: { thisMonth: 10, previousMonth: 0, change: "100", changeText: "New", purchaseCount: 1, formatted: "$10.00" },
  creditUsage: { totalUsed: 0, totalRemaining: 0 },
  recentAddons: [], revenueTrend: [], totalUsers: 20,
};

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const show = (data: unknown) => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(data))));
  return render(<BillingOverview />);
};
/** The count beside a plan's name. */
const line = (label: string) => screen.getByText(label).closest("div.flex.justify-between, div.p-3, div")!.parentElement!;

it("lists every active subscriber under one plan or another", async () => {
  show(DATA);
  expect(await screen.findByText("Still In Free Days")).toBeInTheDocument();
  expect(line("Still In Free Days")).toHaveTextContent(/Still In Free Days\D*2(?!\d)/);
  expect(line("Lifetime And Other Plans")).toHaveTextContent(/Lifetime And Other Plans\D*3(?!\d)/);
  expect(screen.getByText(/2 still in free days, \$198 a month from when they end/)).toBeInTheDocument();
  expect(screen.getByText(/Counts 1 with no start date on record/)).toBeInTheDocument();
});

it("calls what ended ended, since not all of it was cancelled", async () => {
  show(DATA);
  expect((await screen.findByText("Subscriptions Ended (30d)")).nextElementSibling).toHaveTextContent(/^4$/);
  expect(screen.queryByText("Canceled (30d)")).not.toBeInTheDocument();
  expect(screen.getByText("New vs prev")).toBeInTheDocument();
});

it("leaves out the lines nobody is on", async () => {
  show({ ...DATA, committed: { count: 0, monthly: 0 }, subscriptions: { ...DATA.subscriptions, byPlan: { monthly: 1, yearly: 1, other: 0 } } });
  await screen.findByText("Yearly Plan");
  expect(screen.queryByText("Still In Free Days")).not.toBeInTheDocument();
  expect(screen.queryByText("Lifetime And Other Plans")).not.toBeInTheDocument();
});

it.each([
  ["12.5", "+12.5% vs prev", true],
  [12.5, "+12.5% vs prev", true],
  ["+12.5%", "+12.5% vs prev", true],
  [-8, "-8% vs prev", false],
])("reads how add-on sales moved from %s", async (change, words, grew) => {
  show({ ...DATA, addonRevenue: { ...DATA.addonRevenue, change, changeText: undefined } });
  const text = await screen.findByText(words);
  expect(text.className).toContain(grew ? "text-success" : "text-destructive");
});

it("shows a zero where nobody is counted", async () => {
  show({ ...DATA, metrics: { ...DATA.metrics, canceledLast30Days: 0, undatedSubscribers: 0 } });
  const ended = (await screen.findByText("Subscriptions Ended (30d)")).nextElementSibling;
  expect(ended).toHaveTextContent(/^0$/);
  expect(screen.queryByText(/no start date on record/)).not.toBeInTheDocument();
});
