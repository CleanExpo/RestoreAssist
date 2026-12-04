// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// RA-8908 - the analytics page loads by itself, so it must not ask for what the
// caller cannot be given: a written summary without an AI key of the business's
// own, or the billing overview, which only RestoreAssist staff may read.

const toastError = vi.fn();
vi.mock("react-hot-toast", () => ({
  default: { error: (...a: unknown[]) => toastError(...a), success: vi.fn() },
}));
// Every business owner signs up as ADMIN.
vi.mock("next-auth/react", () => ({
  useSession: () => ({ data: { user: { role: "ADMIN" } } }),
}));
const stub = vi.hoisted(() => () => ({ default: () => null }));
vi.mock("../components/AnalyticsFilters", stub);
vi.mock("../components/KPICards", stub);
vi.mock("../components/RevenueChart", stub);
vi.mock("../components/DamageTypesChart", stub);
vi.mock("../components/RevenueProjection", stub);
vi.mock("../components/TopClientsTable", stub);
vi.mock("../components/CompletionMetrics", stub);
vi.mock("../components/MonthlyVolumeChart", stub);
vi.mock("../components/ActivityFeed", stub);
vi.mock("../components/ExecutiveSummary", stub);
vi.mock("../components/StatusPipeline", stub);
vi.mock("../components/ActivityByDay", stub);
vi.mock("../components/PeriodComparison", stub);
vi.mock("../components/InsightsMovers", stub);

import AnalyticsPage from "../page";
import { PlatformOperatorProvider } from "@/app/dashboard/PlatformOperatorContext";

const ANALYTICS = {
  kpis: {
    totalReports: { value: 42, change: "+5%" },
    totalRevenue: { value: 1000, formatted: "$1,000", change: "+1%" },
    avgReportValue: { value: 100, formatted: "$100", change: "0%" },
    avgCompletion: { value: "2", formatted: "2 days", change: "0%" },
  },
  reportTrendData: [{ date: "2026-10-01", reports: 42, revenue: 1000 }],
  hazardDistribution: [],
  insuranceTypeData: [],
  statePerformance: [],
  turnaroundTime: [],
  topClients: [],
};

const NARRATIVE = "/api/analytics/narrative";
const BILLING = "/api/analytics/billing-overview";
const CONNECTIONS = "/api/workspace/provider-connections";
const ADD_KEY = /add your own ai key to see a written summary/i;

const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status });
const own = (provider: string, status = "ACTIVE", workspaceId: string | null = "ws-1") =>
  () => reply(200, { workspaceId, connections: [{ provider, status }] });

let asked: string[] = [];
function serve(connections: () => Response | Promise<Response>) {
  asked = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), "http://localhost").pathname;
      asked.push(path);
      if (path === "/api/analytics") return reply(200, ANALYTICS);
      if (path === CONNECTIONS) return connections();
      if (path === NARRATIVE) {
        return reply(200, {
          narrative: "Reports rose this month.",
          generatedAt: "2026-10-01T00:00:00.000Z",
          cacheHit: false,
        });
      }
      return reply(500, {});
    }),
  );
}

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  toastError.mockClear();
});

describe("analytics: the written summary", () => {
  it.each([
    ["has no connection", () => reply(200, { workspaceId: "ws-1", connections: [] })],
    ["has no workspace", () => reply(200, { workspaceId: null, connections: [] })],
    ["has only an OpenAI key", own("OPENAI")],
    ["has a failed Anthropic key", own("ANTHROPIC", "FAILED")],
    ["has a disabled Anthropic key", own("ANTHROPIC", "DISABLED")],
  ])("is not requested when the business %s", async (_label, connections) => {
    serve(connections);
    render(<AnalyticsPage />);
    expect(await screen.findByText(ADD_KEY)).toBeInTheDocument();
    expect(asked).not.toContain(NARRATIVE);
    expect(toastError).not.toHaveBeenCalledWith(
      expect.anything(),
      { id: "narrative-error" },
    );
  });

  it("is requested when the business has an active Anthropic key", async () => {
    serve(own("ANTHROPIC"));
    render(<AnalyticsPage />);
    expect(await screen.findByText("Reports rose this month.")).toBeInTheDocument();
    expect(screen.queryByText(ADD_KEY)).not.toBeInTheDocument();
  });

  it.each([
    ["is refused", () => reply(500, {})],
    ["throws", () => Promise.reject(new Error("offline"))],
    ["is not a list", () => reply(200, { error: "odd" })],
  ])("is still requested when the key lookup %s", async (_label, connections) => {
    serve(connections);
    render(<AnalyticsPage />);
    expect(await screen.findByText("Reports rose this month.")).toBeInTheDocument();
    expect(screen.queryByText(ADD_KEY)).not.toBeInTheDocument();
  });
});

describe("analytics: the billing overview", () => {
  it("is neither requested nor shown to a business owner", async () => {
    serve(own("ANTHROPIC"));
    render(<AnalyticsPage />);
    await screen.findByText("Reports rose this month.");
    await waitFor(() => expect(asked).toContain("/api/analytics"));
    expect(asked).not.toContain(BILLING);
    expect(screen.queryByText(/admin access required/i)).not.toBeInTheDocument();
  });

  it("is requested for platform support", async () => {
    serve(own("ANTHROPIC"));
    render(
      <PlatformOperatorProvider value>
        <AnalyticsPage />
      </PlatformOperatorProvider>,
    );
    await waitFor(() => expect(asked).toContain(BILLING));
  });
});
