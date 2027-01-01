// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// One period, one person and one set of filters for every card and the export:
// a card that keeps its own answers for different reports than the one beside it.

vi.mock("next-auth/react", () => ({
  useSession: () => signedIn,
}));
const signedIn = vi.hoisted(() => ({
  status: "authenticated",
  data: { user: { id: "boss", role: "ADMIN" } } as { user: Record<string, unknown> } | null,
}));
vi.mock("react-hot-toast", () => ({ default: { error: vi.fn(), success: vi.fn() } }));
const stub = vi.hoisted(() => () => ({ default: () => null }));
vi.mock("../components/KPICards", stub);
vi.mock("../components/RevenueChart", stub);
vi.mock("../components/DamageTypesChart", stub);
vi.mock("../components/RevenueProjection", stub);
vi.mock("../components/TopClientsTable", stub);
vi.mock("../components/CompletionMetrics", stub);
vi.mock("../components/BillingOverview", stub);
vi.mock("../components/ActivityFeed", stub);
vi.mock("../components/StatusPipeline", stub);
vi.mock("../components/ActivityByDay", stub);
vi.mock("../components/PeriodComparison", stub);
vi.mock("../components/InsightsMovers", stub);

import toast from "react-hot-toast";
import { ReportStatus } from "@prisma/client";
import AnalyticsPage from "../page";

const kpi = { value: 1, formatted: "1", change: "0%" };
const PERIOD = { from: "2026-12-01T00:00:00.000Z", to: "2026-12-15T00:00:00.000Z" };
const ANALYTICS = {
  period: PERIOD,
  version: "as-shown",
  kpis: { totalReports: kpi, totalRevenue: kpi, avgReportValue: kpi, avgCompletion: kpi },
  reportTrendData: [{ date: "1 Dec", reports: 1, revenue: 1 }],
  hazardDistribution: [], insuranceTypeData: [], statePerformance: [], turnaroundTime: [], topClients: [],
};
const CARDS = [
  "", "/completion-metrics", "/insights", "/revenue-projections", "/monthly-volume", "/narrative", "/activity-feed",
];

let asked: URL[] = [];
let exported: Record<string, unknown> | null = null;
let exportStatus = 500;
let analytics: unknown = ANALYTICS;
let analyticsStatus = 200;
/** Cards whose request never gets an answer. */
let lost: string[] = [];
/** Cards whose request is still waiting for one. */
let silent: string[] = [];
beforeEach(() => {
  vi.clearAllMocks();
  asked = [];
  exported = null;
  exportStatus = 500;
  analytics = ANALYTICS;
  analyticsStatus = 200;
  lost = [];
  silent = [];
  Object.assign(signedIn, { status: "authenticated", data: { user: { id: "boss", role: "ADMIN" } } });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    asked.push(url);
    if (lost.includes(url.pathname)) throw new TypeError("Failed to fetch");
    if (silent.includes(url.pathname)) {
      return new Promise<Response>((_, give) =>
        init?.signal?.addEventListener("abort", () => give(new DOMException("Aborted", "AbortError"))),
      );
    }
    const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (url.pathname === "/api/analytics") return reply(analytics, analyticsStatus);
    if (url.pathname === "/api/team/members") {
      return reply({ members: [{ id: "tech", name: "Tess", email: "tess@example.com", role: "USER" }] });
    }
    if (url.pathname === "/api/analytics/export") {
      exported = JSON.parse(String(init?.body));
      return reply({}, exportStatus);
    }
    return reply({}, 404);
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const last = (card: string) => asked.filter((u) => u.pathname === `/api/analytics${card}`).at(-1)?.searchParams;
const field = (label: string) =>
  screen.getByText(label).parentElement!.querySelector("select") as HTMLSelectElement;
const ready = () => waitFor(() => expect(field("Date range")).toBeEnabled());

it("sends the same filters to every card and the export", async () => {
  render(<AnalyticsPage />);
  await ready();
  await screen.findByText(/Tess/);

  for (const [label, value] of [["Status", "APPROVED"], ["Hazard", "Water"], ["Team member", "tech"], ["Date range", "14days"]]) {
    fireEvent.change(field(label), { target: { value } });
    await ready();
  }

  const chosen = { status: "APPROVED", hazardType: "Water", userId: "tech" };
  await waitFor(() => {
    for (const card of CARDS) {
      expect(Object.fromEntries(last(card) ?? []), `card ${card || "main"}`).toMatchObject(chosen);
    }
  });
  // The forecast and the months go by a window of their own, and are sent no other.
  const ownWindow = ["/revenue-projections", "/monthly-volume"];
  for (const card of ownWindow) {
    expect([...last(card)!.keys()], card).not.toEqual(expect.arrayContaining([expect.stringMatching(/^(dateRange|from|to)$/)]));
  }

  // They stop at the moment the rest of the page does.
  for (const card of ownWindow) expect(last(card)!.get("now"), card).toBe(last("")!.get("to"));

  // One period, to the millisecond: no card works out its own "now".
  const { from, to } = Object.fromEntries(last("") ?? []);
  expect(new Date(to).getTime() - new Date(from).getTime()).toBe(14 * 24 * 60 * 60 * 1000);
  for (const card of CARDS.filter((c) => !ownWindow.includes(c))) {
    expect(Object.fromEntries(last(card) ?? []), `card ${card || "main"}`).toMatchObject({ dateRange: "14days", from, to });
  }

  fireEvent.click(screen.getByRole("button", { name: /export/i }));
  fireEvent.click(screen.getByRole("button", { name: "Export as CSV" }));
  await waitFor(() => expect(exported).not.toBeNull());
  expect(exported).toMatchObject({ status: "APPROVED", hazardType: "Water", userId: "tech" });
  // The period the figures on the page answered for.
  expect(exported!.dateRange).toEqual(PERIOD);
  expect(exported).toMatchObject({ version: "as-shown", range: "14days" });
});

it("asks for a custom range only once it has two dates in order", async () => {
  const { container } = render(<AnalyticsPage />);
  await ready();
  const before = asked.length;
  fireEvent.change(field("Date range"), { target: { value: "custom" } });
  const dates = container.querySelectorAll<HTMLInputElement>('input[type="date"]');
  fireEvent.change(dates[0], { target: { value: "2026-12-01" } });
  expect(asked).toHaveLength(before);
  expect(screen.getByRole("status")).toHaveTextContent("Choose both dates to change the period");

  // Another choice still applies, to the period the page shows.
  fireEvent.change(field("Status"), { target: { value: "APPROVED" } });
  await waitFor(() => expect(last("")?.get("status")).toBe("APPROVED"));
  expect(last("")?.get("dateRange")).toBe("30days");
  await ready();

  // A year half typed is not a range yet; the whole date is, without leaving the box.
  const waiting = asked.length;
  fireEvent.change(dates[0], { target: { value: "0202-12-01" } });
  fireEvent.change(dates[1], { target: { value: "0202-12-05" } });
  expect(asked).toHaveLength(waiting);
  // It says which rule the dates break.
  expect(screen.getByRole("status")).toHaveTextContent("Choose a first date from 1900 on");
  fireEvent.change(dates[0], { target: { value: "2026-12-09" } });
  fireEvent.change(dates[1], { target: { value: "2026-12-05" } });
  expect(screen.getByRole("status")).toHaveTextContent("Choose a last date on or after the first");
  expect(asked).toHaveLength(waiting);
  fireEvent.change(dates[0], { target: { value: "2026-12-01" } });
  fireEvent.change(dates[1], { target: { value: "2026-12-05" } });
  await waitFor(() => expect(last("")?.get("dateRange")).toBe("custom"));
  expect(last("")?.get("from")).toBe(new Date(2026, 11, 1).toISOString());
  expect(last("")?.get("to")).toBe(new Date(2026, 11, 5, 23, 59, 59, 999).toISOString());
});

it("offers no export while the figures are changing", async () => {
  render(<AnalyticsPage />);
  await ready();
  fireEvent.click(screen.getByRole("button", { name: /export/i }));
  fireEvent.change(field("Status"), { target: { value: "APPROVED" } });
  expect(screen.getByRole("button", { name: "Export as CSV" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Export as CSV" }));
  expect(exported).toBeNull();
  await ready();
  expect(screen.getByRole("button", { name: "Export as CSV" })).toBeEnabled();
});

it("loads the figures again, and saves no file, when they have changed since", async () => {
  exportStatus = 409;
  render(<AnalyticsPage />);
  await ready();
  const before = asked.filter((u) => u.pathname === "/api/analytics").length;
  fireEvent.click(screen.getByRole("button", { name: /export/i }));
  fireEvent.click(screen.getByRole("button", { name: "Export as CSV" }));
  await waitFor(() => expect(asked.filter((u) => u.pathname === "/api/analytics")).toHaveLength(before + 1));
  expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("figures have changed"));
  expect(toast.success).not.toHaveBeenCalled();
});

it("offers no export, forecast or written summary to a reader who may not see prices", async () => {
  analytics = { ...ANALYTICS, kpis: { ...ANALYTICS.kpis, totalRevenue: null, avgReportValue: null } };
  render(<AnalyticsPage />);
  await ready();
  expect(screen.queryByRole("button", { name: /export/i })).not.toBeInTheDocument();
  expect(screen.queryByText("Revenue forecast unavailable")).not.toBeInTheDocument();
  expect(last("/narrative")).toBeUndefined();
});

it("names a person only while the page shows their reports", async () => {
  const others = globalThis.fetch;
  let refuse = false;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
    String(input).includes("/api/team/members")
      ? refuse
        ? new Response("{}", { status: 500 })
        : new Response(JSON.stringify({ members: ["Tess", "Uma"].map((name) => ({
            id: name, name, email: `${name}@example.com`, role: "USER",
          })) }))
      : others(input, init)));
  render(<AnalyticsPage />);
  await ready();
  await screen.findByText(/Uma/);
  fireEvent.change(field("Team member"), { target: { value: "Tess" } });
  await screen.findByText(/Viewing analytics for/);
  await ready();
  refuse = true;
  fireEvent.change(field("Team member"), { target: { value: "Uma" } });
  await ready();
  expect(screen.queryByText(/Viewing analytics for/)).not.toBeInTheDocument();
});

it("says when the summary couldn't be loaded, and tries again", async () => {
  render(<AnalyticsPage />);
  await ready();
  const before = asked.filter((u) => u.pathname === "/api/analytics/insights").length;
  expect(screen.getByText(/top movers and turnaround couldn't be loaded/)).toBeInTheDocument();
  const card = screen.getByText(/top movers and turnaround couldn't be loaded/).parentElement!;
  fireEvent.click(within(card).getByRole("button", { name: "Retry" }));
  await waitFor(() =>
    expect(asked.filter((u) => u.pathname === "/api/analytics/insights")).toHaveLength(before + 1));
});

it("keeps the newer figures when an older request answers late", async () => {
  const answers: Array<(value: number) => void> = [];
  const others = globalThis.fetch;
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname !== "/api/analytics") return others(input, init);
    return new Promise<Response>((resolve) => {
      answers.push((reports) =>
        resolve(new Response(JSON.stringify({
          ...ANALYTICS, hazardDistribution: [{ name: "Water", value: reports, color: "" }],
        }))));
    });
  }));
  const { container } = render(<AnalyticsPage />);
  fireEvent.change(container.querySelector("select")!, { target: { value: "7days" } });
  await waitFor(() => expect(answers).toHaveLength(2));
  answers[1](7);
  await screen.findByText("7 reports");
  answers[0](30);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(screen.getByText("7 reports")).toBeInTheDocument();
  expect(screen.queryByText("30 reports")).not.toBeInTheDocument();
});

it.each([
  ["another person signs in", { id: "tech", role: "USER" }],
  ["the person's role changes", { id: "boss", role: "MANAGER" }],
  ["the person moves to another business", { id: "boss", role: "ADMIN", organizationId: "other" }],
  ["the person signs out", null],
])("starts afresh when %s", async (_what, user) => {
  analytics = { ...ANALYTICS, hazardDistribution: [{ name: "Water", value: 41, color: "" }] };
  const { rerender } = render(<AnalyticsPage />);
  await ready();
  await screen.findByText(/Tess/);
  fireEvent.change(field("Team member"), { target: { value: "tech" } });
  await screen.findByText(/Viewing analytics for/);
  await ready();
  expect(screen.getByText("41 reports")).toBeInTheDocument();

  // The next answers never come: what is on the page is what was left there.
  vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
  signedIn.data = user && { user };
  rerender(<AnalyticsPage />);
  expect(screen.queryByText("41 reports")).not.toBeInTheDocument();
  expect(screen.queryByText(/Tess/)).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /export/i })).not.toBeInTheDocument();
});

it("asks for nothing until it knows who is reading", async () => {
  Object.assign(signedIn, { status: "loading", data: null });
  render(<AnalyticsPage />);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(asked).toEqual([]);
});

it("offers no export for figures that came without a version", async () => {
  analytics = { ...ANALYTICS, version: undefined };
  render(<AnalyticsPage />);
  await ready();
  expect(screen.queryByRole("button", { name: /export/i })).not.toBeInTheDocument();
});

it.each([
  ["while the request is out", false],
  ["while the file is arriving", true],
])("hands no file to the next reader when they change %s", async (_when, answered) => {
  const others = globalThis.fetch;
  const made = vi.fn(() => "blob:x");
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: made, revokeObjectURL: vi.fn() }));
  let arrive: (value: unknown) => void = () => {};
  let signal: AbortSignal | null | undefined;
  const waiting = new Promise((resolve) => { arrive = resolve; });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).includes("/api/analytics/export")) return others(input, init);
    signal = init?.signal;
    if (!answered) await waiting;
    return { ok: true, status: 200, blob: () => waiting.then(() => new Blob(["figures"])) };
  }));
  const { rerender } = render(<AnalyticsPage />);
  await ready();
  fireEvent.click(await screen.findByRole("button", { name: /export/i }));
  fireEvent.click(await screen.findByText(/csv/i));
  await waitFor(() => expect(signal).toBeDefined());
  signedIn.data = { user: { id: "tech", role: "USER" } };
  rerender(<AnalyticsPage />);
  expect(signal!.aborted).toBe(true);
  arrive(undefined);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(made).not.toHaveBeenCalled();
  expect(toast.success).not.toHaveBeenCalled();
  expect(toast.error).not.toHaveBeenCalledWith(expect.stringMatching(/export/i));
});

it("offers no export when the figures couldn't be loaded", async () => {
  render(<AnalyticsPage />);
  await ready();
  expect(screen.getByRole("button", { name: /export/i })).toBeInTheDocument();
  analyticsStatus = 500;
  fireEvent.change(field("Status"), { target: { value: "APPROVED" } });
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Error loading analytics"));
  await ready();
  expect(screen.queryByRole("button", { name: /export/i })).not.toBeInTheDocument();
});

it("names both hazards when they are level", async () => {
  analytics = {
    ...ANALYTICS,
    hazardDistribution: [{ name: "Water", value: 3, color: "" }, { name: "Fire", value: 3, color: "" }],
  };
  render(<AnalyticsPage />);
  expect(await screen.findByText("Fire and Water")).toBeInTheDocument();
  expect(screen.getByText("3 reports each")).toBeInTheDocument();
});

/** Answers every card, each with the stamp `stampOf` gives it for that load. */
function stamped(stampOf: (card: string, load: number) => string) {
  const others = globalThis.fetch;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/workspace/provider-connections") {
      return new Response(JSON.stringify({ workspaceId: "w", connections: [{ provider: "ANTHROPIC", status: "ACTIVE" }] }));
    }
    const card = url.pathname.replace("/api/analytics", "");
    if (!url.pathname.startsWith("/api/analytics") || !CARDS.includes(card)) return others(input, init);
    asked.push(url);
    const load = asked.filter((u) => u.pathname === url.pathname).length;
    const asOf = stampOf(card, load);
    const body: Record<string, unknown> = {
      "": { ...ANALYTICS, hazardDistribution: [{ name: "Water", value: load, color: "" }] },
      "/insights": { summary: `Read ${load}` },
      "/completion-metrics": {}, "/revenue-projections": {}, "/activity-feed": {},
      "/monthly-volume": { monthlyData: [], summary: null },
      "/narrative": { narrative: `Written ${load}`, generatedAt: "2026-12-15T00:00:00Z", cacheHit: false },
    };
    return new Response(JSON.stringify({ ...(body[card] ?? {}) as object, asOf }), { status: body[card] ? 200 : 404 });
  }));
}
const loads = (card: string) => asked.filter((u) => u.pathname === `/api/analytics${card}`).length;
const settle = () => new Promise((resolve) => setTimeout(resolve, 60));

it("loads once when every card was read from the same reports", async () => {
  stamped(() => "same");
  render(<AnalyticsPage />);
  await screen.findByText("Written 1");
  await settle();
  expect(loads("")).toBe(1);
  expect(screen.queryByText(/may not agree/)).not.toBeInTheDocument();
});

it("reads the cards again when a report changed between two of them, and never shows both", async () => {
  // The totals were read before the change and the summary after it.
  stamped((card, load) => (card === "" && load === 1 ? "old" : "new"));
  // Every state the page passes through, not only the one it ends in.
  const shown: string[] = [];
  const watch = new MutationObserver(() => shown.push(document.body.textContent ?? ""));
  watch.observe(document.body, { childList: true, subtree: true, characterData: true });
  render(<AnalyticsPage />);
  await screen.findByText("Read 2");
  await settle();
  watch.disconnect();
  expect(shown.length).toBeGreaterThan(0);
  for (const text of shown) expect(text).not.toMatch(/Read 1|1 reports?\b/);
  expect(loads("")).toBe(2);
  expect(screen.getByText("2 reports")).toBeInTheDocument();
  expect(screen.queryByText(/may not agree/)).not.toBeInTheDocument();
});

it.each(CARDS.slice(1))("reloads the page when %s alone read newer reports", async (card) => {
  // The months and the summary are read after the rest. When the change is seen
  // among the first cards, those two are read after it.
  const later = ["/monthly-volume", "/narrative"];
  const beforeIt = (asked: string) => asked !== card && (later.includes(card) || !later.includes(asked));
  stamped((asked, load) => (load === 1 && beforeIt(asked) ? "old" : "new"));
  render(<AnalyticsPage />);
  await waitFor(() => expect(loads("")).toBe(2));
  await screen.findByText("Read 2");
  await settle();
  expect(loads("")).toBe(2);
});

it("reloads the page when only the written summary is refreshed and figures have changed", async () => {
  let changed = false;
  stamped(() => (changed ? "new" : "old"));
  render(<AnalyticsPage />);
  await screen.findByText("Written 1");
  await settle();
  expect(loads("")).toBe(1);
  changed = true;
  fireEvent.click(screen.getByRole("button", { name: "Refresh AI narrative" }));
  await waitFor(() => expect(loads("")).toBe(2));
});

it("stops, and says so, when reports keep changing", async () => {
  let n = 0;
  stamped(() => `stamp ${n++}`);
  render(<AnalyticsPage />);
  await screen.findByText(/some cards may not agree/);
  await settle();
  const before = loads("");
  expect(before).toBeLessThanOrEqual(3);
  await settle();
  expect(loads("")).toBe(before);
  stamped(() => "calm");
  fireEvent.click(screen.getByRole("button", { name: "Refresh figures" }));
  await waitFor(() => expect(screen.queryByText(/may not agree/)).not.toBeInTheDocument());
});

it("asks for one summary for each choice, once the rest of the page has loaded", async () => {
  // Were the summary asked for as the page starts loading, it would be from before the change.
  stamped((_card, load) => (load === 1 ? "first" : "second"));
  render(<AnalyticsPage />);
  await screen.findByText("Written 1");
  fireEvent.change(field("Status"), { target: { value: "APPROVED" } });
  await screen.findByText("Written 2");
  await settle();
  expect(loads("")).toBe(2);
  expect(loads("/narrative")).toBe(2);
  expect(screen.queryByText(/may not agree/)).not.toBeInTheDocument();
});

it("says once when a file couldn't be made", async () => {
  render(<AnalyticsPage />);
  await ready();
  fireEvent.click(screen.getByRole("button", { name: /export/i }));
  fireEvent.click(screen.getByRole("button", { name: "Export as CSV" }));
  const said = () => vi.mocked(toast.error).mock.calls.filter(([text]) => /export/i.test(String(text)));
  await waitFor(() => expect(said()).not.toHaveLength(0));
  await settle();
  expect(said()).toHaveLength(1);
});

it("filters by every status a report can have", async () => {
  render(<AnalyticsPage />);
  await ready();
  expect([...field("Status").options].map((o) => o.value)).toEqual(["", ...Object.values(ReportStatus)]);
});

it.each([
  ["completion times", "/completion-metrics"],
  ["recent activity", "/activity-feed"],
])("says when the %s couldn't be loaded, and tries again", async (what, card) => {
  render(<AnalyticsPage />);
  await ready();
  const before = loads(card);
  const said = screen.getByText(new RegExp(`${what} couldn't be loaded`));
  fireEvent.click(within(said.parentElement!).getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(loads(card)).toBe(before + 1));
});

it("keeps the page when one card's request gets no answer, and says which", async () => {
  lost = ["/api/analytics/completion-metrics", "/api/analytics/insights"];
  render(<AnalyticsPage />);
  await ready();
  expect(await screen.findByText(/completion times couldn't be loaded/)).toBeInTheDocument();
  expect(screen.queryByText(/Failed to load analytics/)).not.toBeInTheDocument();
  expect(toast.error).not.toHaveBeenCalledWith("Error loading analytics");
});

it("gives no efficiency score while nothing is finished", async () => {
  analytics = { ...ANALYTICS, kpis: { ...ANALYTICS.kpis, avgCompletion: { value: null, formatted: "None finished", change: "—" } } };
  render(<AnalyticsPage />);
  await ready();
  const card = (await screen.findByText("Efficiency score")).parentElement!;
  expect(card).toHaveTextContent("—");
  expect(card).not.toHaveTextContent("%");
});

it("keeps the cards with a window or people of their own when the person has no reports", async () => {
  const none = { ...kpi, value: 0 };
  analytics = {
    ...ANALYTICS, reportTrendData: [],
    kpis: { totalReports: none, totalRevenue: none, avgReportValue: none, avgCompletion: { ...none, value: "0" } },
  };
  render(<AnalyticsPage />);
  await screen.findByText("No reports in this period");
  expect(screen.getByText("Revenue forecast unavailable")).toBeInTheDocument();
  expect(screen.getByText(/recent activity couldn't be loaded/)).toBeInTheDocument();
  await waitFor(() => expect(loads("/monthly-volume")).toBe(1));
});

it("says so, and offers to try again, when the figures themselves never come", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    silent = ["/api/analytics"];
    render(<AnalyticsPage />);
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(field("Date range")).toBeDisabled();
    await act(() => vi.advanceTimersByTimeAsync(15_000));
    expect(field("Date range")).toBeEnabled();
    expect(screen.getByText(/Failed to load analytics/)).toBeInTheDocument();
    silent = [];
    fireEvent.click(screen.getAllByRole("button", { name: "Retry" })[0]);
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(screen.queryByText(/Failed to load analytics/)).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("shows the page without a card that never answers", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    silent = ["/api/analytics/completion-metrics"];
    render(<AnalyticsPage />);
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(field("Date range")).toBeDisabled();
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(field("Date range")).toBeEnabled();
    expect(screen.queryByText(/Failed to load analytics/)).toBeNull();
    // It was called off, not left running.
    const call = vi.mocked(fetch).mock.calls.find(([url]) => String(url).includes("completion-metrics"))!;
    expect(call[1]?.signal?.aborted).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});
