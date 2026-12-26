/**
 * The analytics figures over one set of reports, run through every route that
 * totals them. The database here applies the filters and pages the routes send.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

type Row = ReturnType<typeof report>;
const db = vi.hoisted(() => ({
  reports: [] as Row[],
  users: {} as Record<string, { organizationId: string | null; role: string }>,
  pages: [] as number[],
}));
const writeNarrative = vi.hoisted(() => vi.fn());

vi.mock("next-auth", () => ({ getServerSession: async () => ({ user: { id: "boss", role: "ADMIN" } }) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/auth/redact-money");
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: async () => null }));
vi.mock("@/lib/idempotency", () => ({
  withIdempotency: async (request: Request, _id: string, run: (body: string) => unknown) =>
    run(await request.text()),
}));
vi.mock("@/lib/billing/subscription-gate", () => ({ hasActiveSubscription: async () => true }));
vi.mock("@/lib/ai/resolve-workspace-ai-key", () => ({
  resolveWorkspaceAiKey: async () => ({ apiKey: "test" }),
  NoWorkspaceKeyError: class extends Error {},
}));
vi.mock("@/lib/services/ai/analytics-narrative", () => ({ generateAnalyticsNarrative: writeNarrative }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: {
      findUnique: async ({ where }: { where: { id: string } }) => db.users[where.id] ?? null,
    },
    report: {
      findMany: async ({ where, take, cursor, skip = 0 }: Query) => {
        const rows = db.reports
          .filter(
            (r) =>
              r.userId === where.userId &&
              (!where.createdAt.gte || r.createdAt >= where.createdAt.gte) &&
              (!where.createdAt.lte || r.createdAt <= where.createdAt.lte) &&
              (!where.createdAt.lt || r.createdAt < where.createdAt.lt) &&
              (where.AND ?? []).every((c) => !c.status || c.status === r.status),
          )
          .sort((a, b) => (a.id < b.id ? -1 : 1));
        const from = cursor ? rows.findIndex((r) => r.id === cursor.id) + skip : 0;
        const page = rows.slice(from, from + take);
        db.pages.push(page.length);
        return page;
      },
    },
  },
}));

interface Query {
  where: {
    userId: string;
    createdAt: { gte?: Date; lte?: Date; lt?: Date };
    AND?: Array<{ status?: string }>;
  };
  take: number;
  skip?: number;
  cursor?: { id: string };
}

import { GET as main } from "../route";
import { GET as completion } from "../completion-metrics/route";
import { GET as insights } from "../insights/route";
import { GET as monthly } from "../monthly-volume/route";
import { GET as projections } from "../revenue-projections/route";
import { GET as narrative } from "../narrative/route";
import { POST as exportReports } from "../export/route";

const NOW = new Date("2026-12-27T02:00:00Z");
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000);
let made = 0;
function report(createdAt: Date, over: Record<string, unknown> = {}) {
  return {
    id: `r${String(made++).padStart(6, "0")}`,
    userId: "boss",
    title: "Job",
    status: "DRAFT",
    createdAt,
    updatedAt: createdAt,
    completionDate: null as Date | null,
    totalCost: 100 as number | null,
    estimates: [] as Array<{ totalIncGST: number }>,
    propertyAddress: "1 Victoria Street, Brisbane QLD 4000",
    propertyPostcode: "4000",
    hazardType: "Water",
    insuranceType: null,
    clientName: "Client",
    insurerName: null,
    client: null,
    user: { organization: { country: "AU" } },
    ...over,
  };
}

type Route = (request: NextRequest) => Promise<Response>;
const get = async (route: unknown, query = "") => {
  const res = await (route as Route)(new NextRequest(`http://localhost/api/analytics?${query}`));
  return { status: res.status, body: await res.json() };
};
const csv = async (body: unknown) => {
  const res = await (exportReports as Route)(
    new NextRequest("http://localhost/api/analytics/export", { method: "POST", body: JSON.stringify(body) }),
  );
  return { status: res.status, text: await res.text() };
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  db.reports = [];
  db.pages = [];
  db.users = {
    boss: { organizationId: "org", role: "ADMIN" },
    tech: { organizationId: "org", role: "USER" },
    stranger: { organizationId: "other", role: "USER" },
  };
  writeNarrative.mockReset().mockResolvedValue({ ok: true, data: { narrative: "Steady." } });
});
afterEach(() => vi.useRealTimers());

describe("analytics figures", () => {
  it("answers for 14 days, not 30, on every card", async () => {
    db.reports = [report(daysAgo(3)), report(daysAgo(20))];
    expect((await get(main, "dateRange=14days")).body.kpis.totalReports.value).toBe(1);
    expect((await get(completion, "dateRange=14days")).body.overall.totalReports).toBe(1);
    expect((await get(insights, "dateRange=14days")).body.periodComparison).toMatchObject({
      currentReports: 1,
      previousReports: 1,
    });
    await get(narrative, "dateRange=14days");
    expect(writeNarrative.mock.calls[0][0].input).toMatchObject({
      period: "Last 14 days",
      deltas: { reports: { current: 1, previous: 1 } },
    });
  });

  it("keeps to a custom range on every card and in the export", async () => {
    db.reports = [report(daysAgo(3)), report(daysAgo(20), { title: "In range" }), report(daysAgo(40))];
    const range = { from: daysAgo(25).toISOString(), to: daysAgo(15).toISOString() };
    const query = `dateRange=custom&from=${range.from}&to=${range.to}`;
    expect((await get(main, query)).body.kpis.totalReports.value).toBe(1);
    expect((await get(completion, query)).body.overall.totalReports).toBe(1);
    expect((await get(insights, query)).body.periodComparison.currentReports).toBe(1);
    const { text } = await csv({ format: "csv", dateRange: range });
    expect(text.trim().split("\n")).toHaveLength(2);
    expect(text).toContain("In range");
  });

  it.each([["main", main], ["completion", completion], ["insights", insights], ["narrative", narrative]])(
    "asks for a real range instead of guessing one: %s",
    async (_name, route) => {
      expect((await get(route, "dateRange=custom")).status).toBe(400);
    },
  );

  it("totals the chosen status only", async () => {
    db.reports = [report(daysAgo(1)), report(daysAgo(1), { status: "APPROVED", totalCost: 250 })];
    expect((await get(main, "status=APPROVED")).body.kpis.totalRevenue.value).toBe(250);
    expect((await get(monthly, "status=APPROVED")).body.summary.totalRevenue).toBe(250);
  });

  it("shows a quiet period after a busy one as a fall", async () => {
    db.reports = [report(daysAgo(40)), report(daysAgo(41))];
    const { body } = await get(main, "dateRange=30days");
    expect(body.kpis.totalReports).toEqual({ value: 0, change: "-100%" });
    expect(body.periodComparison.previous.reports).toBe(2);
  });

  it("counts reports that aren't finished, without calling them finished", async () => {
    db.reports = [report(daysAgo(5), { updatedAt: daysAgo(1) }), report(daysAgo(4), { updatedAt: daysAgo(1) })];
    expect((await get(completion)).body.overall).toMatchObject({
      totalReports: 2,
      completedReports: 0,
      completionRate: 0,
    });
    expect((await get(main)).body.kpis.avgCompletion.value).toBe("0.0");
  });

  it("puts revenue in the state the address ends with", async () => {
    db.reports = [report(daysAgo(1))];
    expect((await get(main)).body.statePerformance).toEqual([{ state: "QLD", value: 100 }]);
  });

  it("adds up monthly and year-to-date revenue, estimates first", async () => {
    db.reports = [report(daysAgo(1), { estimates: [{ totalIncGST: 1100 }] }), report(daysAgo(2))];
    const { summary, monthlyData } = (await get(monthly)).body;
    expect(summary.totalRevenue).toBe(1200);
    expect(summary.ytd).toEqual({ reports: 2, revenue: 1200 });
    expect(monthlyData.at(-1)).toMatchObject({ month: "2026-12", revenue: 1200 });
  });

  it("puts an early-morning report in the reader's month", async () => {
    db.reports = [report(new Date("2026-11-30T22:00:00Z"))]; // 8 am, 1 December, Brisbane
    const months = (await get(monthly, "timeZone=Australia/Brisbane")).body.monthlyData;
    expect(months.at(-1)).toMatchObject({ month: "2026-12", reports: 1 });
    expect(months.at(-2).reports).toBe(0);
  });

  it("counts every report past one page", async () => {
    db.reports = Array.from({ length: 2300 }, () => report(daysAgo(2)));
    expect((await get(main)).body.kpis.totalReports.value).toBe(2300);
    expect(db.pages.slice(0, 3)).toEqual([1000, 1000, 300]);
    expect((await get(monthly)).body.summary.totalReports).toBe(2300);
    expect((await get(insights)).body.periodComparison.currentReports).toBe(2300);
    const { text } = await csv({ format: "csv", dateRange: { from: daysAgo(5), to: NOW } });
    expect(text.trim().split("\n")).toHaveLength(2301);
  });
});

describe("the revenue forecast", () => {
  it("starts tomorrow, however old the last report is, and has three different totals", async () => {
    db.reports = [report(daysAgo(60), { totalCost: 6100 })];
    const { body } = await get(projections, "days=30&timeZone=UTC");
    expect(body.projected).toHaveLength(30);
    expect(body.projected[0].date).toBe("2026-12-28");
    expect(body.historical.at(-1)).toMatchObject({ date: "2026-12-27", revenue: 0 });
  });

  it("totals 30, 60 and 90 days whatever length the chart asks for", async () => {
    // The same revenue every day for 90 days: the forecast is that day, repeated.
    db.reports = Array.from({ length: 91 }, (_, i) => report(daysAgo(i)));
    const { body } = await get(projections, "days=30&timeZone=UTC");
    expect(body.projectedTotals).toEqual({ days30: 3000, days60: 6000, days90: 9000 });
  });

  it.each(["0", "-5", "soon", "1000000000"])("answers for days=%s with a sensible length", async (days) => {
    const { body } = await get(projections, `days=${days}`);
    expect(body.projected.length).toBeGreaterThan(0);
    expect(body.projected.length).toBeLessThanOrEqual(365);
  });
});

describe("whose reports", () => {
  beforeEach(() => {
    db.reports = [report(daysAgo(1), { userId: "tech", title: "Tech job" }), report(daysAgo(1), { title: "Own job" })];
  });
  const range = { from: daysAgo(5).toISOString(), to: NOW.toISOString() };

  it("exports and describes the chosen team member's reports", async () => {
    const { text } = await csv({ format: "csv", dateRange: range, userId: "tech" });
    expect(text).toContain("Tech job");
    expect(text).not.toContain("Own job");
    await get(narrative, "userId=tech");
    expect(writeNarrative.mock.calls[0][0].input.deltas.reports.current).toBe(1);
  });

  it.each([["someone in another business", "stranger", "ADMIN"], ["anyone, for a technician", "tech", "USER"]])(
    "refuses %s",
    async (_name, userId, role) => {
      db.users.boss.role = role;
      expect((await csv({ format: "csv", dateRange: range, userId })).status).toBe(403);
      expect((await get(narrative, `userId=${userId}`)).status).toBe(403);
      expect((await get(monthly, `userId=${userId}`)).status).toBe(403);
    },
  );

  it.each([undefined, {}, { from: "2026-12-05", to: "2026-12-01" }])(
    "asks for dates when an export has %o",
    async (dateRange) => {
      expect((await csv({ format: "csv", dateRange })).status).toBe(400);
    },
  );
});
