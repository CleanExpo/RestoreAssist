/**
 * The analytics figures over one set of reports, run through every route that
 * totals them. The database here applies the filters and pages the routes send.
 */
import ExcelJS from "exceljs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { matches } from "@/lib/__tests__/helpers/where-matches";

type Row = ReturnType<typeof report>;
const db = vi.hoisted(() => ({
  reports: [] as Row[],
  users: {} as Record<string, { organizationId: string | null; role: string; organizationLeftAt?: Date }>,
  pages: [] as number[],
  transactions: [] as unknown[],
  /** Something that happens while the next figures are being read. */
  meanwhile: undefined as (() => void) | undefined,
  /** Days that are not the person's own, as ownRecords would leave them out. */
  notOwn: undefined as { gte: Date; lt: Date } | undefined,
  /** What people made for another business before joining this one. */
  elsewhere: [] as Array<{ userId: string; createdAt: { gte: Date; lt: Date } }>,
  elsewhereReadBy: [] as unknown[],
}));
const writeNarrative = vi.hoisted(() => vi.fn());

vi.mock("next-auth", () => ({ getServerSession: async () => ({ user: { id: "boss", role: "ADMIN" } }) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/auth/redact-money");
vi.mock("@/lib/auth/own-records", () => ({
  ownRecords: async (userId: string) => ({ userId, ...(db.notOwn && { NOT: { createdAt: db.notOwn } }) }),
  madeElsewhere: async (_organizationId: string, client: unknown) => {
    db.elsewhereReadBy.push(client);
    return db.elsewhere;
  },
}));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: async () => null }));
vi.mock("@/lib/idempotency", () => ({
  notStored: (response: Response) => response,
  withIdempotency: async (request: Request, _id: string, run: (body: string) => unknown) =>
    run(await request.text()),
}));
const subscribed = vi.hoisted(() => vi.fn());
vi.mock("@/lib/billing/subscription-gate", () => ({ hasActiveSubscription: subscribed }));
vi.mock("@/lib/ai/resolve-workspace-ai-key", () => ({
  resolveWorkspaceAiKey: async () => ({ apiKey: "test" }),
  NoWorkspaceKeyError: class extends Error {},
}));
vi.mock("@/lib/services/ai/analytics-narrative", () => ({ generateAnalyticsNarrative: writeNarrative }));
vi.mock("@/lib/prisma", () => {
  /** Only what a query asks for, as the database gives it: a field left out of it isn't there. */
  const selected = (row: unknown, { select, take, orderBy }: Selection): unknown => {
    if (Array.isArray(row)) {
      const newestFirst = orderBy?.createdAt === "desc" ? -1 : 1;
      return [...row]
        .sort((a, b) => (+(a.createdAt ?? 0) - +(b.createdAt ?? 0)) * newestFirst)
        .slice(0, take)
        .map((each) => selected(each, { select }));
    }
    if (!row || !select) return row;
    return Object.fromEntries(
      Object.entries(select)
        .filter(([, wanted]) => wanted)
        .map(([name, wanted]) => {
          const value = (row as Record<string, unknown>)[name];
          return [name, wanted === true ? value : selected(value, wanted as Selection)];
        }),
    );
  };
  const user = {
    findUnique: async ({ where }: { where: { id: string } }) => db.users[where.id] ?? null,
  };
  const prisma = {
    // Reports are read only through the client a transaction hands over, which
    // sees the database as it stood at one moment.
    $transaction: (run: (tx: unknown) => unknown, options: unknown) => {
      db.transactions.push(options);
      return run({ report, user });
    },
    user,
  };
  const report = {
      findMany: async ({ where, orderBy, take, cursor, skip = 0, select }: Query) => {
        const [[by, way]] = Object.entries(orderBy) as Array<[keyof Row, string]>;
        const rows = db.reports
          .filter((r) => matches(r, where))
          .sort((a, b) => (a[by]! < b[by]! ? -1 : 1) * (way === "desc" ? -1 : 1));
        const from = cursor ? rows.findIndex((r) => r.id === cursor.id) + skip : 0;
        const page = rows.slice(from, from + take);
        db.pages.push(page.length);
        if (select && ("totalCost" in select || "completionDate" in select)) {
          db.meanwhile?.();
          db.meanwhile = undefined;
        }
        if (!select) throw new Error("name the fields the card needs");
        return page.map((r) => selected(r, { select }));
      },
  };
  return { prisma };
});

interface Query {
  where: Record<string, unknown>;
  orderBy: Record<string, string>;
  take: number;
  skip?: number;
  cursor?: { id: string };
  select?: Record<string, unknown>;
}
interface Selection {
  select?: Record<string, unknown>;
  take?: number;
  orderBy?: { createdAt?: "asc" | "desc" };
}

import { canSeeMoney } from "@/lib/auth/redact-money";
import { GET as main } from "../route";
import { GET as completion } from "../completion-metrics/route";
import { GET as insights } from "../insights/route";
import { GET as monthly } from "../monthly-volume/route";
import { GET as projections } from "../revenue-projections/route";
import { GET as narrative } from "../narrative/route";
import { GET as activity } from "../activity-feed/route";
import { POST as exportReports } from "../export/route";

const NOW = new Date("2026-12-27T02:00:00Z");
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000);
let made = 0;
function report(createdAt: Date, over: Record<string, unknown> = {}) {
  // Whoever dated its finish saved it then, unless the date is still to come.
  const { completionDate } = over;
  const madeBy = String(over.userId ?? "boss");
  const finished = completionDate instanceof Date && completionDate > createdAt && completionDate <= NOW;
  return {
    id: `r${String(made++).padStart(6, "0")}`,
    userId: "boss",
    title: "Job",
    isSample: false,
    status: "DRAFT",
    createdAt,
    updatedAt: finished ? completionDate : createdAt,
    lastEditedAt: finished ? completionDate : (null as Date | null),
    completionDate: null as Date | null,
    totalCost: 100 as number | null,
    estimates: [] as Array<{ totalIncGST: number; createdAt?: Date; updatedAt?: Date }>,
    propertyAddress: "1 Victoria Street, Brisbane QLD 4000",
    propertyPostcode: "4000",
    hazardType: "Water",
    insuranceType: null,
    clientName: "Client",
    insurerName: null,
    clientId: null as string | null,
    client: null as { name: string; company: string | null; updatedAt?: Date } | null,
    user: {
      id: madeBy, role: db.users[madeBy]?.role ?? "USER", organizationId: "org", organization: { country: "AU" },
    },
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
  db.transactions = [];
  db.meanwhile = undefined;
  db.notOwn = undefined;
  db.elsewhere = [];
  db.elsewhereReadBy = [];
  db.users = {
    boss: { organizationId: "org", role: "ADMIN" },
    tech: { organizationId: "org", role: "USER" },
    stranger: { organizationId: "other", role: "USER" },
  };
  subscribed.mockReset().mockResolvedValue(true);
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

  const HAZARDS = ["Water", " WATER_DAMAGE", "_water damage", "mold growth", "Mould", "sewage_overflow"];

  it.each([["Water", 3], ["Mould", 2], ["Fire", 0], ["Other", 1]])(
    "totals %s reports however they were stored, on every card and in the export",
    async (hazardType, count) => {
      // Finished today, begun and changed on other days.
      db.reports = HAZARDS.map((hazard, i) =>
        report(daysAgo(i + 2), { hazardType: hazard, status: "COMPLETED", completionDate: daysAgo(0.5), updatedAt: daysAgo(0.25) }),
      );
      const query = `hazardType=${hazardType}`;
      expect((await get(main, query)).body.kpis.totalReports.value).toBe(count);
      expect((await get(completion, query)).body.overall.totalReports).toBe(count);
      expect((await get(insights, query)).body.periodComparison.currentReports).toBe(count);
      expect((await get(monthly, query)).body.summary.ytd.reports).toBe(count);
      expect((await get(activity, query)).body.activities).toHaveLength(count);
      const { historical } = (await get(projections, query)).body;
      expect(historical.reduce((sum: number, d: { revenue: number }) => sum + d.revenue, 0)).toBe(count * 100);
      if (count > 0) {
        await get(narrative, query);
        expect(writeNarrative.mock.calls[0][0].input.deltas.reports.current).toBe(count);
        const range = { from: daysAgo(30).toISOString(), to: NOW.toISOString() };
        const { text } = await csv({ format: "csv", dateRange: range, hazardType });
        expect(text.trim().split("\n")).toHaveLength(count + 1);
      }
    },
  );

  it("names the hazard the same way in the file as on the page", async () => {
    db.reports = HAZARDS.map((hazardType) => report(daysAgo(2), { hazardType }));
    const range = { from: daysAgo(30).toISOString(), to: NOW.toISOString() };
    const { text } = await csv({ format: "csv", dateRange: range, hazardType: "Water" });
    expect(text.trim().split("\n").slice(1).map((row) => row.split(",")[4])).toEqual(Array(3).fill('"Water"'));
  });

  it("names a hazard the same way on every card", async () => {
    db.reports = HAZARDS.map((hazardType) =>
      report(daysAgo(3), { hazardType, status: "COMPLETED", completionDate: daysAgo(1) }),
    );
    const { hazardDistribution, turnaroundTime } = (await get(main)).body;
    expect(hazardDistribution.map((h: { name: string; value: number }) => [h.name, h.value])).toEqual([
      ["Water", 3], ["Mould", 2], ["Sewage overflow", 1],
    ]);
    expect(turnaroundTime).toHaveLength(3);
    expect((await get(completion)).body.byHazardType).toHaveLength(3);
    const { topHazard, slowestHazards, fastestHazards } = (await get(insights)).body;
    expect(topHazard).toEqual({ name: "Water", count: 3 });
    for (const list of [slowestHazards, fastestHazards]) {
      expect(list.map((h: { hazard: string }) => h.hazard).sort()).toEqual(["Mould", "Sewage overflow", "Water"]);
    }
  });

  it("refuses a status there isn't, instead of answering for every report", async () => {
    for (const route of [main, completion, insights, monthly, projections, narrative, activity]) {
      expect((await get(route, "status=FINISHED")).status).toBe(400);
    }
    const range = { from: daysAgo(5).toISOString(), to: NOW.toISOString() };
    expect((await csv({ format: "csv", dateRange: range, status: "FINISHED" })).status).toBe(400);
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
    expect((await get(main)).body.kpis.avgCompletion).toMatchObject({ value: null, formatted: "None finished", count: 0 });
  });

  it("gives no average, and no fall, for a period with nothing finished in it", async () => {
    const finished = (days: number) =>
      report(daysAgo(days), { status: "COMPLETED", completionDate: daysAgo(days - 1), updatedAt: daysAgo(days - 1) });
    db.reports = [finished(40), report(daysAgo(5), { updatedAt: daysAgo(5) })];
    expect((await get(main, "dateRange=30days")).body.kpis.avgCompletion).toEqual({
      value: null, formatted: "None finished", change: "—", note: "No times in this period to compare", finished: 0, count: 0,
    });
    // Nor a rise, when it is the period before that has nothing.
    db.reports = [finished(5)];
    expect((await get(main, "dateRange=30days")).body.kpis.avgCompletion).toMatchObject({
      value: 24, change: "—", note: "No times before to compare with", count: 1,
    });
    db.reports = [];
    expect((await get(completion)).body.overall).toMatchObject({ avgDays: null, medianDays: null, p95Days: null });
  });

  it("refuses a filter left blank, instead of answering for everything", async () => {
    for (const route of [main, completion, insights, monthly, projections, narrative, activity]) {
      for (const name of ["status", "hazardType", "userId", "dateRange", "timeZone"]) {
        expect((await get(route, `${name}=`)).status, `${name} on ${route.name}`).toBe(400);
      }
    }
  });

  it("puts revenue in the state the address ends with", async () => {
    db.reports = [report(daysAgo(1))];
    expect((await get(main)).body.statePerformance).toEqual([{ state: "QLD", reports: 1, value: 100 }]);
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
    // The same report, for a reader in UTC, whatever clock this runs on.
    const inUtc = (await get(monthly, "timeZone=UTC")).body.monthlyData;
    expect([inUtc.at(-2).reports, inUtc.at(-1).reports]).toEqual([1, 0]);
  });

  it("counts a month's finished and unfinished reports", async () => {
    db.reports = [
      report(daysAgo(1), { status: "COMPLETED", completionDate: daysAgo(0.5) }),
      report(daysAgo(2), { status: "APPROVED" }),
      report(daysAgo(3)),
      report(daysAgo(4), { status: "PENDING", completionDate: daysAgo(1) }),
    ];
    expect((await get(monthly)).body.monthlyData.at(-1)).toMatchObject({ reports: 4, completed: 2, pending: 2 });
  });

  // The older limits were 5,000 for the page and 10,000 for the export.
  it.each([5001, 10_001])("counts all %i reports, the last one included", async (length) => {
    db.reports = Array.from({ length }, () => report(daysAgo(2)));
    Object.assign(db.reports[length - 1], { title: "The last one", totalCost: 777, updatedAt: daysAgo(0.1), lastEditedAt: daysAgo(0.1) });
    const revenue = (length - 1) * 100 + 777;
    const { kpis } = (await get(main)).body;
    expect([kpis.totalReports.value, kpis.totalRevenue.value]).toEqual([length, revenue]);
    // Every page is read as the database stood at one moment.
    expect(Math.max(...db.pages)).toBe(1000);
    expect(db.transactions).toEqual(Array(4).fill(expect.objectContaining({ isolationLevel: "RepeatableRead" })));
    expect((await get(monthly)).body.summary).toMatchObject({ totalReports: length, totalRevenue: revenue });
    expect((await get(completion)).body.overall.totalReports).toBe(length);
    // The newest change, though it is read last.
    expect((await get(activity, "limit=1")).body.activities).toMatchObject([
      { timestamp: daysAgo(0.1).toISOString(), report: { id: db.reports[length - 1].id } },
    ]);
    expect((await get(insights)).body.periodComparison).toMatchObject({ currentReports: length, currentRevenue: revenue });
    const { historical } = (await get(projections)).body;
    expect(historical.reduce((sum: number, d: { revenue: number }) => sum + d.revenue, 0)).toBe(revenue);
    await get(narrative);
    expect(writeNarrative.mock.calls[0][0].input.deltas.revenue.current).toBe(revenue);
    const { text } = await csv({ format: "csv", dateRange: { from: daysAgo(5), to: NOW } });
    expect(text.trim().split("\n")).toHaveLength(length + 1);
    expect(text).toContain("The last one");
  });

  it("goes by the latest of several estimates, on every card and in the export", async () => {
    db.reports = [report(daysAgo(1), {
      estimates: [
        { totalIncGST: 200, createdAt: daysAgo(0.6) },
        { totalIncGST: 300, createdAt: daysAgo(0.2) },
        { totalIncGST: 100, createdAt: daysAgo(0.9) },
      ],
    })];
    expect((await get(main)).body.kpis.totalRevenue.value).toBe(300);
    expect((await get(monthly)).body.summary.totalRevenue).toBe(300);
    expect((await get(insights)).body.periodComparison.currentRevenue).toBe(300);
    expect((await get(projections)).body.historical.at(-2).revenue).toBe(300);
    await get(narrative);
    expect(writeNarrative.mock.calls[0][0].input.deltas.revenue.current).toBe(300);
    const { text } = await csv({ format: "csv", dateRange: { from: daysAgo(5), to: NOW } });
    expect(text).toContain("$300.00");
  });

  it("refuses a filter there isn't, instead of answering as if it weren't there", async () => {
    for (const route of [main, completion, insights, monthly, projections, narrative, activity]) {
      expect((await get(route, "hazard=Water")).status, route.name).toBe(400);
    }
    // What one card takes is no filter of another's.
    expect((await get(main, "months=3")).status).toBe(400);
    expect((await get(narrative, "period=month&dateRange=7days")).status).toBe(400);
    const dateRange = { from: daysAgo(5).toISOString(), to: NOW.toISOString() };
    expect((await csv({ format: "csv", dateRange, hazardType: " " })).status).toBe(400);
  });

  it("refuses a filter given twice, instead of reading only the first", async () => {
    for (const route of [main, completion, insights, monthly, projections, narrative, activity]) {
      expect((await get(route, "status=DRAFT&status=APPROVED")).status).toBe(400);
      expect((await get(route, "hazardType=Water&hazardType=Fire")).status).toBe(400);
    }
  });
});

describe("the chart's points", () => {
  const points = async (from: string, to: string) =>
    (await get(main, `dateRange=custom&timeZone=Australia/Brisbane&from=${from}&to=${to}`)).body.reportTrendData;

  it("keeps the same week of two years apart, by the reader's calendar", async () => {
    // Both ends fall in 2026 on a server that keeps UTC. In Brisbane the first
    // is 1 January 2026 and the last is 1 January 2027.
    db.reports = [report(new Date("2026-01-01T12:00:00Z")), report(new Date("2026-12-31T20:00:00Z"))];
    const shown = await points("2025-12-31T14:00:00.000Z", "2026-12-31T21:00:00.000Z");
    expect(shown.map((p: { date: string; reports: number }) => [p.date, p.reports])).toEqual([
      ["Jan Week 1 2026", 1], ["Jan Week 1 2027", 1],
    ]);
  });

  it("names the year of each day when the days are of two", async () => {
    db.reports = [report(new Date("2026-12-30T02:00:00Z")), report(new Date("2027-01-02T02:00:00Z"))];
    const dates = async (from: string, to: string) => (await points(from, to)).map((p: { date: string }) => p.date);
    vi.setSystemTime(new Date("2027-01-05T02:00:00Z"));
    expect(await dates("2026-12-28", "2027-01-03")).toEqual(["30 Dec 2026", "2 Jan 2027"]);
    expect(await dates("2026-12-28", "2026-12-31")).toEqual(["30 Dec"]);
  });

  it("goes by day for a whole month, and by week past it", async () => {
    db.reports = [report(new Date("2026-10-05T00:00:00Z")), report(new Date("2026-10-06T00:00:00Z"))];
    expect(await points("2026-10-01", "2026-10-31")).toHaveLength(2);
    expect(await points("2026-10-01", "2026-11-01")).toHaveLength(1);
  });
});

describe("what the figures say", () => {
  it("adds money to the cent before it shows or ranks it", async () => {
    // 0.1 + 0.2 is a hair over 0.3, which would put Zed first.
    db.reports = [
      ...[0.1, 0.2].map((totalCost) => report(daysAgo(1), { clientName: "Zed", totalCost })),
      ...[0.3, 0].map((totalCost) => report(daysAgo(1), { clientName: "Amy", totalCost })),
    ];
    expect((await get(main)).body.topClients.map((c: { name: string }) => c.name)).toEqual(["Amy", "Zed"]);
    db.reports.pop();
    db.reports.pop();
    const { monthlyData, summary } = (await get(monthly)).body;
    expect([monthlyData.at(-1).revenue, summary.totalRevenue, summary.ytd.revenue]).toEqual([0.3, 0.3, 0.3]);
  });

  it("shows $25 as $25", async () => {
    db.reports = [report(daysAgo(1), { totalCost: 25 })];
    expect((await get(main)).body.kpis.totalRevenue.formatted).toBe("$25");
    expect((await get(insights)).body.summary).toContain("Revenue is $25 across 1 report,");
  });

  it("shows no change when amounts that cancel out leave a residue", async () => {
    db.reports = [0.1, 0.2, -0.3].map((totalCost) => report(daysAgo(1), { totalCost }));
    expect((await get(main)).body.kpis.totalRevenue).toMatchObject({ value: 0, change: "0%" });
    expect((await get(main)).body.topClients[0].revenue).toBe(0);
    const { periodComparison, topGrowingClients } = (await get(insights)).body;
    expect(periodComparison.revenueChangePct).toBe(0);
    expect(topGrowingClients).toEqual([]);
    await get(narrative);
    expect(writeNarrative.mock.calls[0][0].input.deltas).toMatchObject({
      revenue: { changePct: 0 }, topClientMovers: [{ current: 0, delta: 0 }],
    });
  });

  it("names every hazard that leads when several are level", async () => {
    db.reports = ["Water", "Fire", "Water", "Fire", "Mould"].map((hazardType) => report(daysAgo(1), { hazardType }));
    const { topHazard, summary } = (await get(insights)).body;
    expect(topHazard).toEqual({ name: "Fire and Water", count: 2 });
    expect(summary).toContain("Fire and Water lead with 2 reports each.");
  });

  it("calls the slowest hazard the slowest, even from one job", async () => {
    const took = (hazardType: string, hours: number) => {
      const createdAt = daysAgo(20);
      return report(createdAt, {
        hazardType, status: "COMPLETED", completionDate: new Date(createdAt.getTime() + hours * 3_600_000),
      });
    };
    db.reports = [took("Water", 5), took("Water", 5), took("Fire", 90)];
    const { slowestHazards, fastestHazards, summary } = (await get(insights)).body;
    expect(slowestHazards).toEqual([
      { hazard: "Fire", avgHours: 90, count: 1 }, { hazard: "Water", avgHours: 5, count: 2 },
    ]);
    expect(fastestHazards[0].hazard).toBe("Water");
    expect(summary).toContain("Slowest turnaround: Fire (avg 90.0h, 1 job).");
  });

  const pairs = (rows: Array<[string, number | null, number | null]>) =>
    rows.flatMap(([clientName, before, now]) => [
      ...(before === null ? [] : [report(daysAgo(40), { clientName, totalCost: before })]),
      ...(now === null ? [] : [report(daysAgo(1), { clientName, totalCost: now })]),
    ]);
  const growing = async () =>
    (await get(insights)).body.topGrowingClients.map((c: { name: string }) => c.name);

  it("lists small growth, and ranks by the whole change", async () => {
    db.reports = pairs([
      ["Point four", 10_000, 10_040], ["One point one", 1000, 1011], ["One point four", 1000, 1014], ["Level", 500, 500],
    ]);
    expect(await growing()).toEqual(["One point four", "One point one", "Point four"]);
  });

  it("counts a client whose credit is over as growing", async () => {
    db.reports = pairs([["Credit over", -100, null], ["Gone", 100, null]]);
    expect((await get(insights)).body.topGrowingClients).toEqual([
      { name: "Credit over", currentRevenue: 0, currentReports: 0, revenueChangePct: 100, reportChangePct: -100, isNew: false },
    ]);
  });

  it("chooses and orders clients by reports for a reader who may not see prices", async () => {
    const lists = async () => [
      (await get(main)).body.topClients.map((c: { name: string }) => c.name),
      await growing(),
    ];
    const names = ["A", "B", "C", "D", "E", "F"];
    const priced = (prices: number[]) =>
      names.flatMap((clientName, i) =>
        Array.from({ length: i < 2 ? 2 : 1 }, () => report(daysAgo(1), { clientName, totalCost: prices[i] })),
      );
    vi.mocked(canSeeMoney).mockResolvedValue(false);
    db.reports = priced([0, 0, 0, 0, 0, 900]);
    const before = await lists();
    expect(before).toEqual([["A", "B", "C", "D", "E"], ["A", "B", "C", "D", "E"]]);
    // Other prices, the same lists: nothing about them shows.
    db.reports = priced([5, 900, 0, -40, 7, 0]);
    expect(await lists()).toEqual(before);
    vi.mocked(canSeeMoney).mockResolvedValue(true);
    expect((await lists())[0][0]).toBe("B");
  });

  it("averages over every day of the period, and finds the highest calendar day", async () => {
    db.reports = [report(daysAgo(50), { totalCost: 9000 }), report(daysAgo(49), { totalCost: 100.4 })];
    const { body } = await get(main, "dateRange=90days&timeZone=UTC");
    expect(body.daily).toEqual({ average: { revenue: 101.12 }, highest: { revenue: 9000 } });
  });

  it("shows the smallest credit as the highest day when every day was a credit", async () => {
    const days = [0, 1, 2, 3].map((n) => report(daysAgo(n), { totalCost: -100 * (n + 1) }));
    const query = `dateRange=custom&timeZone=UTC&from=2026-12-24&to=2026-12-27`;
    db.reports = days;
    expect((await get(main, query)).body.daily.highest.revenue).toBe(-100);
    // A day without a report took nothing, which is more than a credit.
    db.reports = days.slice(0, 3);
    expect((await get(main, query)).body.daily.highest.revenue).toBe(0);
    db.reports = [];
    expect((await get(main, query)).body.daily.highest.revenue).toBe(0);
  });

  it("calls a smaller credit a rise and a bigger one a fall, on every card", async () => {
    const pair = (before: number, now: number) => [
      report(daysAgo(40), { totalCost: before }), report(daysAgo(1), { totalCost: now }),
    ];
    for (const [before, now, change] of [[-100, -50, 50], [-100, -200, -100], [-100, 100, 200]]) {
      db.reports = pair(before, now);
      expect((await get(main)).body.kpis.totalRevenue.change).toBe(`${change > 0 ? "+" : ""}${change}%`);
      const { periodComparison, topGrowingClients } = (await get(insights)).body;
      expect(periodComparison.revenueChangePct).toBe(change);
      expect(topGrowingClients).toHaveLength(change > 0 ? 1 : 0);
      writeNarrative.mockClear();
      await get(narrative, "refresh=1");
      expect(writeNarrative.mock.calls[0][0].input.deltas.revenue.changePct).toBe(change);
    }
  });

  it("keeps two clients with one name apart, on every card and in the export", async () => {
    const smith = (id: string | null, company: string | null, totalCost: number) => ({
      clientId: id, clientName: "Sam Smith", totalCost, client: id ? { name: "Sam Smith", company } : null,
    });
    db.reports = [
      report(daysAgo(1), smith("client-aaa111", "Acme", 300)),
      report(daysAgo(2), smith("client-bbb222", null, 200)),
      report(daysAgo(3), smith(null, null, 100)),
    ];
    const names = ["Sam Smith (Acme)", "Sam Smith (client bbb222)", "Sam Smith (no client chosen)"];
    expect((await get(main)).body.topClients.map((c: { name: string }) => c.name)).toEqual(names);
    expect((await get(insights)).body.topGrowingClients.map((c: { name: string }) => c.name).sort()).toEqual(names);
    await get(narrative);
    expect(
      writeNarrative.mock.calls[0][0].input.deltas.topClientMovers.map((m: { key: string }) => m.key),
    ).toEqual(names);
    const { text } = await csv({ format: "csv", dateRange: { from: daysAgo(30).toISOString(), to: NOW.toISOString() } });
    for (const name of names) expect(text).toContain(name);
  });

  it("keeps the cents in the parts, so they add up to the total", async () => {
    db.reports = [report(daysAgo(1), { totalCost: 0.4 }), report(daysAgo(3), { totalCost: 0.4 })];
    const { body } = await get(main);
    const parts = body.reportTrendData.map((d: { revenue: number }) => d.revenue);
    expect(parts).toEqual([0.4, 0.4]);
    expect(body.kpis.totalRevenue.value).toBe(0.8);
  });

  it("counts an estimate revised to $0 as $0", async () => {
    db.reports = [report(daysAgo(1), { estimates: [{ totalIncGST: 0 }], totalCost: 700 })];
    expect((await get(main)).body.kpis.totalRevenue.value).toBe(0);
    expect((await get(monthly)).body.summary.totalRevenue).toBe(0);
  });

  it("counts a job that took 39 days", async () => {
    db.reports = [report(daysAgo(40), { status: "COMPLETED", completionDate: daysAgo(1) })];
    expect((await get(main, "dateRange=90days")).body.kpis.avgCompletion).toMatchObject({ value: 936, formatted: "936.0 hrs" });
    expect((await get(completion, "dateRange=90days")).body.overall.avgDays).toBe(39);
  });

  it("counts a job that took more than a year", async () => {
    db.reports = [report(daysAgo(400), { status: "COMPLETED", completionDate: daysAgo(1) })];
    const range = `dateRange=custom&from=${daysAgo(401).toISOString()}&to=${NOW.toISOString()}`;
    const { overall, byHazardType } = (await get(completion, range)).body;
    expect(overall.avgDays).toBe(399);
    expect(byHazardType).toEqual([{ hazardType: "Water", avgDays: 399, count: 1 }]);
  });

  it("averages the year to date over every day so far, today included", async () => {
    // 2 am UTC on 27 December, the 361st day: noon in Brisbane.
    db.reports = [report(daysAgo(1), { totalCost: 361_000 })];
    const { body } = await get(main, "dateRange=ytd&timeZone=UTC");
    expect(body.daily.average.revenue).toBe(1000);
  });

  it("shows no change as no change", async () => {
    db.reports = [report(daysAgo(40), { totalCost: 1000 }), report(daysAgo(1), { totalCost: 1000 })];
    const { body } = await get(main);
    expect(body.kpis.totalReports.change).toBe("0%");
    expect(body.kpis.totalRevenue.change).toBe("0%");
  });

  it("gives a client's revenue as an amount, to the cent", async () => {
    db.reports = [report(daysAgo(1), { totalCost: 100.45 }), report(daysAgo(2), { totalCost: -300.2 })];
    expect((await get(main)).body.topClients).toEqual([{ name: "Client", reports: 2, revenue: -199.75 }]);
  });

  it("totals the whole year to date, however few months are shown", async () => {
    db.reports = [report(daysAgo(1)), report(daysAgo(200)), report(daysAgo(400))];
    const { summary, monthlyData } = (await get(monthly, "months=2")).body;
    expect(monthlyData).toHaveLength(2);
    expect(summary).toMatchObject({ totalReports: 1, ytd: { reports: 2, revenue: 200 } });
  });

  it("lists only clients that grew as growing", async () => {
    db.reports = [
      report(daysAgo(40), { clientName: "Halved", totalCost: 200 }), report(daysAgo(1), { clientName: "Halved" }),
      report(daysAgo(40), { clientName: "Doubled" }), report(daysAgo(1), { clientName: "Doubled", totalCost: 200 }),
    ];
    const { topGrowingClients } = (await get(insights)).body;
    expect(topGrowingClients.map((c: { name: string }) => c.name)).toEqual(["Doubled"]);
  });

  it("compares three months with the three before, however few months are shown", async () => {
    db.reports = [report(daysAgo(1)), ...[95, 100, 120, 130].map((days) => report(daysAgo(days)))];
    const all = (await get(monthly, "timeZone=UTC")).body.summary.growthRate;
    expect(all).toBe(-75);
    for (const months of [1, 2, 4, 5]) {
      expect((await get(monthly, `months=${months}&timeZone=UTC`)).body.summary.growthRate).toBe(all);
    }
  });

  it("gives no percentage for a rise from nothing, on any card", async () => {
    db.reports = [report(daysAgo(1))];
    expect((await get(monthly)).body.summary.growthRate).toBeNull();
    const { kpis, periodComparison } = (await get(main)).body;
    expect([kpis.totalReports.change, kpis.totalRevenue.change, periodComparison.changes.revenue]).toEqual(["New", "New", "New"]);
    const { body } = await get(insights);
    expect(body.periodComparison).toMatchObject({ revenueChangePct: null, reportChangePct: null });
    expect(body.topGrowingClients).toMatchObject([{ name: "Client", isNew: true }]);
    expect(body.summary).toContain("Revenue is $100 across 1 report, with none in the period before.");
    await get(narrative, "refresh=1");
    expect(writeNarrative.mock.calls[0][0].input.deltas.revenue.changePct).toBeNull();
  });

  it("rounds a change the same way on every card", async () => {
    db.reports = [report(daysAgo(40), { totalCost: 1000 }), report(daysAgo(1), { totalCost: 1126 })];
    expect((await get(main)).body.kpis.totalRevenue.change).toBe("+12.6%");
    const { body } = await get(insights);
    expect(body.periodComparison.revenueChangePct).toBe(12.6);
    expect(body.summary).toContain("Revenue is up 12.6% with");
    await get(narrative, "refresh=1");
    expect(writeNarrative.mock.calls[0][0].input.deltas.revenue.changePct).toBe(12.6);
  });

  it("doesn't call a report finished before the day it is due", async () => {
    db.reports = [
      report(daysAgo(5), { completionDate: daysAgo(-9) }),
      report(daysAgo(5), { status: "COMPLETED", completionDate: daysAgo(-9), lastEditedAt: daysAgo(4), updatedAt: daysAgo(1) }),
    ];
    expect((await get(completion)).body.overall).toMatchObject({ totalReports: 2, completedReports: 1 });
    expect((await get(main)).body.kpis.avgCompletion.value).toBe(24);
  });

  it("leaves the demo job every new account is given out of every figure", async () => {
    db.reports = [report(daysAgo(1), { isSample: true, totalCost: 9000 }), report(daysAgo(1))];
    expect((await get(main)).body.kpis.totalRevenue.value).toBe(100);
    expect((await get(insights)).body.periodComparison.currentRevenue).toBe(100);
    expect((await get(monthly)).body.summary.totalReports).toBe(1);
    expect((await get(completion)).body.overall.totalReports).toBe(1);
    expect((await get(activity, "userId=boss")).body.activities).toHaveLength(1);
    expect((await get(activity)).body.activities).toHaveLength(1);
    await get(narrative, "refresh=1");
    expect(writeNarrative.mock.calls[0][0].input.deltas.reports.current).toBe(1);
  });

  it("puts states level on reports in the order of their names when prices are hidden", async () => {
    const at = (state: string, totalCost: number) =>
      report(daysAgo(1), { propertyAddress: `1 High St, Town ${state}`, propertyPostcode: null, totalCost });
    const states = async () => (await get(main)).body.statePerformance.map((row: { state: string }) => row.state);
    vi.mocked(canSeeMoney).mockResolvedValue(false);
    for (const [vic, qld, nsw] of [[900, 100, 5], [5, 900, 100], [1, 2, 900]]) {
      db.reports = [at("VIC", vic), at("QLD", qld), at("NSW", nsw)];
      expect(await states()).toEqual(["NSW", "QLD", "VIC"]);
    }
    vi.mocked(canSeeMoney).mockResolvedValue(true);
    db.reports = [at("VIC", 900), at("QLD", 100), at("NSW", 5)];
    expect(await states()).toEqual(["VIC", "QLD", "NSW"]);
  });

  it("names the period it answered for, for the export to ask for", async () => {
    const { period } = (await get(main, "dateRange=7days")).body;
    expect(period).toEqual({ from: daysAgo(7).toISOString(), to: NOW.toISOString() });
  });

  it("applies the filters and period to the recent activity", async () => {
    db.reports = [
      report(daysAgo(1), { title: "Approved", status: "APPROVED" }),
      report(daysAgo(1), { title: "Draft" }),
      report(daysAgo(20), { title: "Old", status: "APPROVED" }),
    ];
    const { activities } = (await get(activity, "dateRange=7days&status=APPROVED&userId=boss")).body;
    expect(activities.map((a: { report: { title: string } }) => a.report.title)).toEqual(["Approved"]);
  });
});

describe("recent activity", () => {
  const titles = async (query: string) =>
    (await get(activity, query)).body.activities.map((a: { report: { title: string } }) => a.report.title);

  it("goes by the day it shows: the completion, or else the last change", async () => {
    db.reports = [
      report(daysAgo(60), { title: "Finished long ago, edited today", status: "COMPLETED", completionDate: daysAgo(50), updatedAt: daysAgo(0) }),
      report(daysAgo(60), { title: "Finished this week", status: "COMPLETED", completionDate: daysAgo(3), updatedAt: daysAgo(3) }),
      report(daysAgo(60), { title: "Edited this week", updatedAt: daysAgo(2), lastEditedAt: daysAgo(2) }),
      report(daysAgo(4), { title: "Begun this week" }),
      report(daysAgo(40), { title: "Untouched" }),
      // An export saved it, and nobody has worked on it.
      report(daysAgo(40), { title: "Exported", updatedAt: daysAgo(1) }),
    ];
    expect(await titles("dateRange=7days")).toEqual(["Edited this week", "Finished this week", "Begun this week"]);
    expect(await titles("dateRange=7days&limit=2")).toEqual(["Edited this week", "Finished this week"]);
    expect(await titles("dateRange=90days&limit=1")).toEqual(["Edited this week"]);
    // However few are listed, it says how many there are.
    expect((await get(activity, "dateRange=7days&limit=1")).body.total).toBe(3);
  });

  it("lists a report on the day of the event it names, or not at all", async () => {
    // Midnight falls between the two saves of a new report.
    const created = new Date("2026-12-25T23:59:40Z");
    db.reports = [
      report(created, { title: "New", updatedAt: new Date("2026-12-26T00:00:10Z") }),
      report(created, { title: "Corrected", lastEditedAt: new Date("2026-12-26T00:00:20Z"), updatedAt: daysAgo(0.1) }),
      report(daysAgo(60), { title: "Approved", status: "APPROVED", completionDate: daysAgo(50), updatedAt: daysAgo(0.5) }),
      report(daysAgo(60), { title: "Undated", status: "COMPLETED", lastEditedAt: daysAgo(0.5), updatedAt: daysAgo(0.1) }),
    ];
    const on = async (day: string) =>
      (await get(activity, `dateRange=custom&timeZone=UTC&from=${day}&to=${day}`)).body.activities;
    expect(await on("2026-12-26")).toMatchObject([
      { type: "completed", description: "Completed report: Undated", timestamp: daysAgo(0.5).toISOString() },
      // Someone changed it, though within a minute of making it on the last day.
      { type: "updated", description: "Updated report: Corrected", timestamp: "2026-12-26T00:00:20.000Z" },
    ]);
    expect(await on("2026-12-25")).toMatchObject([{ type: "created", timestamp: created.toISOString() }]);
    expect(await on("2026-11-07")).toMatchObject([{ type: "completed", report: { title: "Approved" } }]);
    // All read as the database stood at one moment.
    expect(db.transactions).toEqual(Array(15).fill(expect.objectContaining({ isolationLevel: "RepeatableRead" })));
  });

  it("lists only your own when you ask for your own, and says which it is", async () => {
    db.reports = [report(daysAgo(1), { title: "Mine" }), report(daysAgo(2), { title: "Theirs", userId: "tech" })];
    expect(await titles("")).toEqual(["Mine", "Theirs"]);
    expect(await titles("userId=boss")).toEqual(["Mine"]);
    expect(await titles("userId=tech")).toEqual(["Theirs"]);
    expect((await get(activity)).body.wholeBusiness).toBe(true);
    expect((await get(activity, "userId=boss")).body.wholeBusiness).toBe(false);
    // Someone in no business has only their own to list.
    db.users.boss.organizationId = null;
    expect(await titles("")).toEqual(["Mine"]);
    expect((await get(activity, "userId=tech")).status).toBe(400);
  });

  it.each([
    ["ADMIN", ["Mine", "Technician's", "Manager's"]],
    ["MANAGER", ["Mine", "Technician's"]],
    ["USER", ["Mine"]],
    ["VIEWER", ["Mine"]],
  ])("keeps one list of people for a %s, named or not", async (role, expected) => {
    Object.assign(db.users, {
      boss: { organizationId: "org", role },
      lead: { organizationId: "org", role: "MANAGER" },
      partner: { organizationId: "org", role: "ADMIN" },
    });
    db.reports = [
      report(daysAgo(1), { title: "Mine" }),
      report(daysAgo(2), { title: "Technician's", userId: "tech" }),
      report(daysAgo(3), { title: "Manager's", userId: "lead" }),
      report(daysAgo(4), { title: "Other admin's", userId: "partner" }),
    ];
    expect(await titles("")).toEqual(expected);
    expect((await get(activity, "userId=")).status).toBe(400);
    expect((await get(activity)).body.wholeBusiness).toBe(expected.length > 1);
    for (const [id, title] of [["tech", "Technician's"], ["lead", "Manager's"], ["partner", "Other admin's"]]) {
      expect((await get(activity, `userId=${id}`)).status).toBe(expected.includes(title) ? 200 : 403);
    }
  });

  it("goes by one list of the business's people, read with the reports", async () => {
    db.reports = [report(daysAgo(1))];
    await get(activity);
    expect(db.elsewhereReadBy.length).toBeGreaterThan(0);
    for (const client of db.elsewhereReadBy) expect(client).toHaveProperty("report");
  });

  it("stamps what it lists apart from the figures beside it", async () => {
    db.reports = [report(daysAgo(1)), report(daysAgo(2), { userId: "tech" })];
    const before = (await get(activity)).body;
    expect((await get(activity)).body.feedAsOf).toBe(before.feedAsOf);
    db.reports[1].updatedAt = daysAgo(0.1);
    const after = (await get(activity)).body;
    // A colleague's change isn't one to the reader's figures.
    expect(after.asOf).toBe(before.asOf);
    expect(after.feedAsOf).not.toBe(before.feedAsOf);
  });

  it("reads the whole business, however many people are in it, and no other", async () => {
    db.reports = [
      ...Array.from({ length: 600 }, (_, i) => report(daysAgo(2), { userId: `person-${i}` })),
      report(daysAgo(1), { userId: "person-599", title: "Newest" }),
      report(daysAgo(0.5), { userId: "stranger", title: "Elsewhere", user: { organizationId: "other" } }),
    ];
    expect(await titles("limit=1")).toEqual(["Newest"]);
  });

  it.each(["soon", "0", "-1", "1.5", "", "1e1"])("refuses limit=%s", async (limit) => {
    expect((await get(activity, `limit=${limit}`)).status).toBe(400);
  });
});

describe("the written summary", () => {
  const ask = (query: string) => get(narrative, `timeZone=Etc/GMT%2B1&${query}`);
  beforeEach(() => {
    db.reports = [report(daysAgo(1))];
  });

  it.each([
    ["a report is added", () => db.reports.push(report(daysAgo(1)))],
    ["a price changes", () => Object.assign(db.reports[0], { totalCost: 250 })],
    ["a report leaves the period", () => vi.setSystemTime(new Date(NOW.getTime() + 29.5 * 86_400_000))],
  ])("is written again when %s", async (_what, change) => {
    expect((await ask("refresh=1")).body.cacheHit).toBe(false);
    expect((await ask("")).body.cacheHit).toBe(true);
    change();
    expect((await ask("")).body.cacheHit).toBe(false);
  });

  it("is kept for the hour, and written again when asked", async () => {
    const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000).toISOString();
    const page = (minutes: number) => {
      const to = new Date(NOW.getTime() + minutes * 60_000);
      return `dateRange=30days&from=${new Date(to.getTime() - 30 * 86_400_000).toISOString()}&to=${at(minutes)}`;
    };
    expect((await ask(page(0))).body.cacheHit).toBe(false);
    expect((await ask(page(5))).body.cacheHit).toBe(true);
    expect((await ask(`${page(5)}&refresh=1`)).body.cacheHit).toBe(false);
    vi.setSystemTime(at(66));
    expect((await ask(page(66))).body.cacheHit).toBe(false);
    expect(writeNarrative).toHaveBeenCalledTimes(3);
  });

  it("lets the oldest go once there are 500", async () => {
    await ask("");
    for (let i = 0; i < 500; i++) {
      db.reports[0].totalCost = 1000 + i;
      await ask("");
    }
    writeNarrative.mockClear();
    await ask("");
    expect(writeNarrative).not.toHaveBeenCalled();
    db.reports[0].totalCost = 100;
    await ask("");
    expect(writeNarrative).toHaveBeenCalledTimes(1);
  });

  it("is not handed back once the subscription has ended", async () => {
    expect((await ask("refresh=1")).status).toBe(200);
    subscribed.mockResolvedValue(false);
    expect((await ask("")).status).toBe(402);
    expect(writeNarrative).toHaveBeenCalledTimes(1);
  });

  it("is written once for two tabs asking together, and again after a failure", async () => {
    db.reports[0].totalCost = 4321;
    let finish = (_: unknown) => {};
    writeNarrative.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const both = [ask(""), ask("refresh=1")];
    await vi.waitFor(() => expect(writeNarrative).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    finish({ ok: false, reason: "PARSE_FAILED" });
    expect((await Promise.all(both)).map((r) => r.status)).toEqual([502, 502]);
    expect(writeNarrative).toHaveBeenCalledTimes(1);
    expect((await ask("")).body).toMatchObject({ narrative: "Steady.", cacheHit: false });
    expect(writeNarrative).toHaveBeenCalledTimes(2);
  });

  it("answers the older period names for their own length, or not at all", async () => {
    await ask("period=quarter");
    expect(writeNarrative.mock.calls[0][0].input.period).toBe("Last 90 days");
    expect((await ask("period=year")).status).toBe(400);
  });
});

describe("whose reports count", () => {
  it("totals only the person's own reports, on every card and in the export", async () => {
    db.reports = [report(daysAgo(1)), report(daysAgo(5)), report(daysAgo(6))];
    db.notOwn = { gte: daysAgo(10), lt: daysAgo(4) };
    expect((await get(main)).body.kpis.totalReports.value).toBe(1);
    expect((await get(completion)).body.overall.totalReports).toBe(1);
    expect((await get(insights)).body.periodComparison.currentReports).toBe(1);
    expect((await get(monthly)).body.summary.totalReports).toBe(1);
    await get(narrative, "refresh=1");
    expect(writeNarrative.mock.calls[0][0].input.deltas.reports.current).toBe(1);
    const { historical } = (await get(projections, "days=30")).body;
    expect(historical.reduce((sum: number, d: { revenue: number }) => sum + d.revenue, 0)).toBe(100);
    db.users.tech = { ...db.users.tech, organizationLeftAt: daysAgo(4) };
    db.elsewhere = [{ userId: "tech", createdAt: db.notOwn }];
    db.reports.push(report(daysAgo(1), { userId: "tech" }), report(daysAgo(5), { userId: "tech" }));
    expect((await get(activity, "userId=tech")).body.activities).toHaveLength(1);
    // The team feed narrows each person who came from elsewhere, and only them.
    expect((await get(activity)).body.activities).toHaveLength(4);
    const { text } = await csv({ format: "csv", dateRange: { from: daysAgo(30).toISOString(), to: NOW.toISOString() } });
    expect(text.trim().split("\n")).toHaveLength(2);
  });
});

describe("someone who moves while their figures are read", () => {
  it.each<[string, () => Promise<{ status: number; body: unknown }>]>([
    ["main", () => get(main, "userId=tech")],
    ["completion", () => get(completion, "userId=tech")],
    ["insights", () => get(insights, "userId=tech")],
    ["monthly", () => get(monthly, "userId=tech")],
    ["projections", () => get(projections, "userId=tech")],
    ["narrative", () => get(narrative, "userId=tech&refresh=1")],
    ["activity", () => get(activity, "userId=tech")],
  ])("isn't looked for in the business they went to: %s", async (_name, ask) => {
    db.reports = [report(daysAgo(1), { userId: "tech", title: "Made there" })];
    expect((await ask()).status).toBe(200);
    db.meanwhile = () => { db.users.tech = { ...db.users.tech, organizationId: "other" }; };
    const answer = await ask();
    expect(answer.status).toBe(403);
    expect(JSON.stringify(answer)).not.toContain("Made there");
  });
});

it("stops the forecast and the months at the moment the page was read", async () => {
  db.reports = [report(daysAgo(2)), report(new Date(+NOW - 60_000))];
  const at = new Date(+NOW - 3_600_000).toISOString();
  expect((await get(monthly)).body.summary.totalReports).toBe(2);
  expect((await get(monthly, `now=${at}`)).body.summary.totalReports).toBe(1);
  const total = async (query: string) =>
    (await get(projections, query)).body.historical.reduce((sum: number, d: { revenue: number }) => sum + d.revenue, 0);
  expect(await total("")).toBe(200);
  expect(await total(`now=${at}`)).toBe(100);
  for (const card of [monthly, projections]) {
    for (const bad of ["", "soon", "2026-12-27", "2026-99-99T00:00:00Z"]) {
      expect((await get(card, `now=${bad}`)).status, bad).toBe(400);
    }
  }
});

describe("the revenue forecast", () => {
  it("says how many days had a report, and claims no confidence it can't work out", async () => {
    db.reports = [report(daysAgo(3)), report(daysAgo(3)), report(daysAgo(9))];
    const { body } = await get(projections, "days=30&timeZone=UTC");
    expect(body.historical).toHaveLength(90);
    expect(body.observedDays).toBe(2);
    expect(body.projected[0]).not.toHaveProperty("confidence");
  });

  it("learns from the reader's last 90 days, today included", async () => {
    // 28 September is 90 days before 27 December, so it is one day too old.
    db.reports = [
      report(new Date("2026-09-28T13:59:00Z")), // 11:59 pm, 28 September, Brisbane
      report(new Date("2026-09-28T14:00:00Z")), // midnight, 29 September, Brisbane
    ];
    const { historical } = (await get(projections, "days=30&timeZone=Australia/Brisbane")).body;
    expect(historical).toHaveLength(90);
    expect(historical[0]).toMatchObject({ date: "2026-09-29", revenue: 100 });
  });

  it("starts tomorrow, however old the last report is, and has three different totals", async () => {
    db.reports = [report(daysAgo(60), { totalCost: 6100 })];
    const { body } = await get(projections, "days=30&timeZone=UTC");
    expect(body.projected).toHaveLength(30);
    expect(body.projected[0].date).toBe("2026-12-28");
    expect(body.historical).toHaveLength(90);
    expect(body.historical[0]).toMatchObject({ date: "2026-09-29", revenue: 0 });
    expect(body.historical.at(-1)).toMatchObject({ date: "2026-12-27", revenue: 0 });
  });

  it("totals 30, 60 and 90 days whatever length the chart asks for", async () => {
    // The same revenue every day for 90 days: the forecast is that day, repeated.
    db.reports = Array.from({ length: 91 }, (_, i) => report(daysAgo(i)));
    const { body } = await get(projections, "days=30&timeZone=UTC");
    expect(body.projectedTotals).toEqual({ days30: 3000, days60: 6000, days90: 9000 });
  });

  it.each([100.1, 33.33, 0.07])("calls $%d a day, every day, stable", async (totalCost) => {
    db.reports = Array.from({ length: 91 }, (_, i) => report(daysAgo(i), { totalCost }));
    expect((await get(projections, "days=30&timeZone=UTC")).body).toMatchObject({ trend: "stable", slope: 0 });
  });

  it("adds a forecast up before it rounds it", async () => {
    db.reports = Array.from({ length: 91 }, (_, i) => report(daysAgo(i), { totalCost: 10.4 }));
    const { body } = await get(projections, "days=90&timeZone=UTC");
    expect(body.projectedTotals).toEqual({ days30: 312, days60: 624, days90: 936 });
    expect(body.projected[0].revenue).toBe(10.4);
  });
});

describe("whose reports", () => {
  beforeEach(() => {
    db.reports = [
      report(daysAgo(1), { userId: "tech", title: "Tech job" }),
      report(daysAgo(2), { userId: "tech", title: "Second tech job" }),
      report(daysAgo(1), { title: "Own job" }),
    ];
  });
  const range = { from: daysAgo(5).toISOString(), to: NOW.toISOString() };

  it("exports and describes the chosen team member's reports", async () => {
    const { text } = await csv({ format: "csv", dateRange: range, userId: "tech" });
    expect(text).toContain("Tech job");
    expect(text).not.toContain("Own job");
    await get(narrative, "userId=tech");
    expect(writeNarrative.mock.calls[0][0].input.deltas.reports.current).toBe(2);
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

  it.each([
    null,
    { format: "word", dateRange: range },
    { format: "csv", dateRange: range, hazardType: 7 },
    { format: "csv", dateRange: range, userId: { not: "boss" } },
    { format: "csv", dateRange: { from: "2026-02-01", to: "2026-02-30" } },
  ])("refuses an export asked for with %o", async (body) => {
    expect((await csv(body)).status).toBe(400);
  });

  it.each<[string, () => void]>([
    ["a client's company", () => (db.reports[0].client!.company = "Acme")],
    ["who the client is", () => (db.reports[0].clientId = "another")],
    ["the address", () => (db.reports[0].propertyAddress = "2 Queen Street, Sydney NSW 2000")],
    ["the title", () => (db.reports[0].title = "Renamed")],
    ["when it was finished", () => (db.reports[0].completionDate = daysAgo(0.5))],
    ["when it was begun", () => (db.reports[0].createdAt = daysAgo(2))],
    ["a report in the period before", () => (db.reports[1].totalCost = 5)],
  ])("refuses a file when %s has changed", async (_what, change) => {
    db.reports = [
      report(daysAgo(1), { clientId: "c1", client: { name: "Sam", company: null } }), report(daysAgo(10)),
    ];
    const { version, period } = (await get(main, "dateRange=7days")).body;
    const ask = () => csv({ format: "csv", dateRange: period, range: "7days", version });
    expect((await ask()).status).toBe(200);
    // Saved again with nothing shown changed.
    db.reports[0].updatedAt = daysAgo(0.1);
    expect((await ask()).status).toBe(200);
    change();
    expect((await ask()).status).toBe(409);
  });

  it.each(["ytd", "90days", "custom"])("exports the figures of a page showing %s", async (range) => {
    db.reports = [report(daysAgo(1)), report(daysAgo(95)), report(daysAgo(370))];
    const dates = range === "custom" ? "&from=2026-12-01&to=2026-12-27" : "";
    const { version, period } = (await get(main, `dateRange=${range}&timeZone=Australia/Sydney${dates}`)).body;
    expect((await csv({ format: "csv", dateRange: period, range, version, timeZone: "Australia/Sydney" })).status).toBe(200);
  });

  it("refuses an empty version rather than skip the check", async () => {
    expect((await csv({ format: "csv", dateRange: range, version: "" })).status).toBe(400);
  });

  it("refuses a file when the figures have changed since the page loaded", async () => {
    db.reports = [report(daysAgo(1), { title: "First" })];
    const { version, period } = (await get(main)).body;
    const ask = () => csv({ format: "csv", dateRange: period, version });
    expect((await ask()).status).toBe(200);
    db.reports[0].estimates = [{ totalIncGST: 250 }];
    expect((await ask()).status).toBe(409);
    db.reports[0].estimates = [];
    db.reports.push(report(daysAgo(2)));
    expect((await ask()).status).toBe(409);
  });

  it("gives headings alone when there are no reports", async () => {
    db.reports = [];
    const { status, text } = await csv({ format: "csv", dateRange: range });
    expect(status).toBe(200);
    expect(text.trim().split("\n")).toHaveLength(1);
    expect(text).toContain("Report ID");
  });

  it.each([undefined, {}, { from: "2026-12-05", to: "2026-12-01" }, { from: "", to: "" }])(
    "asks for dates when an export has %o",
    async (dateRange) => {
      expect((await csv({ format: "csv", dateRange })).status).toBe(400);
    },
  );
});

it.each([
  ["a filter there isn't", { hazard: "Water" }],
  ["a person left blank", { userId: "" }],
  ["a hazard left blank", { hazardType: "" }],
  ["a date there isn't", { dateRange: { from: "2026-12-01", to: "2026-12-20", until: "2026-12-10" } }],
])("refuses an export asked for with %s, instead of leaving it out", async (_what, asked) => {
  const dateRange = { from: "2026-12-01", to: "2026-12-20" };
  expect((await csv({ format: "csv", dateRange })).status).toBe(200);
  expect((await csv({ format: "csv", dateRange, ...asked })).status).toBe(400);
});

it("shows one amount for one total, to the cent, on every card", async () => {
  for (const [totalCost, shown] of [[30.5, "$30.50"], [0.25, "$0.25"], [40, "$40"]] as const) {
    db.reports = [report(daysAgo(1), { totalCost })];
    const { kpis, periodComparison, daily } = (await get(main, "dateRange=7days")).body;
    expect([kpis.totalRevenue.formatted, kpis.avgReportValue.formatted]).toEqual([shown, shown]);
    expect([kpis.totalRevenue.value, kpis.avgReportValue.value, periodComparison.current.revenue]).toEqual(Array(3).fill(totalCost));
    expect(daily.highest.revenue).toBe(totalCost);
    const { summary, periodComparison: compared } = (await get(insights, "dateRange=7days")).body;
    expect(summary).toContain(`Revenue is ${shown} across`);
    expect(compared.currentRevenue).toBe(totalCost);
    await get(narrative, "dateRange=7days&refresh=1");
    expect(writeNarrative.mock.lastCall![0].input.deltas.revenue.current).toBe(totalCost);
  }
});

it("rounds a turnaround the same way everywhere, and says how many jobs it is from", async () => {
  const took = (minutes: number) =>
    report(daysAgo(2), { status: "COMPLETED", completionDate: new Date(+daysAgo(2) + minutes * 60_000) });
  for (const [minutes, shown] of [[69, "1.2"], [1, "<0.1"]] as const) {
    db.reports = [took(minutes), took(minutes)];
    const { kpis, turnaroundTime } = (await get(main)).body;
    expect(kpis.avgCompletion.formatted).toBe(`${shown} hrs`);
    // Unrounded, for what is worked out from it.
    expect(kpis.avgCompletion.value).toBeCloseTo(minutes / 60, 6);
    expect(turnaroundTime).toMatchObject([{ hazard: "Water", count: 2 }]);
    const { summary, slowestHazards } = (await get(insights)).body;
    expect(summary).toContain(`Slowest turnaround: Water (avg ${shown}h, 2 jobs).`);
    expect(slowestHazards[0].avgHours).toBeCloseTo(minutes / 60, 6);
  }
});

it("says how close stable revenue is to the period before", async () => {
  db.reports = [report(daysAgo(40), { totalCost: 100 }), report(daysAgo(1), { totalCost: 103 })];
  expect((await get(insights)).body.summary).toContain(
    "Revenue is stable at $103 across 1 report, within 5% of the period before (+3%).",
  );
});

it("keeps a finish as it is when the day it was due goes by", async () => {
  // Finished on the 24th, when it was not due until the 28th.
  db.reports = [
    report(new Date("2026-12-23T00:00:00Z"), {
      status: "COMPLETED", completionDate: new Date("2026-12-28T00:00:00Z"),
      lastEditedAt: new Date("2026-12-24T00:00:00Z"), updatedAt: new Date("2026-12-24T00:00:00Z"),
    }),
  ];
  for (const now of ["2026-12-27T12:00:00Z", "2026-12-29T12:00:00Z"]) {
    vi.setSystemTime(new Date(now));
    expect((await get(main)).body.kpis.avgCompletion.value).toBe(24);
  }
});

it("answers for archived reports alone when asked", async () => {
  db.reports = [report(daysAgo(1)), report(daysAgo(1), { status: "ARCHIVED", totalCost: 40 })];
  expect((await get(main, "status=ARCHIVED")).body.kpis.totalRevenue.value).toBe(40);
});

describe("cards read one by one", () => {
  const cards = { main, completion, insights, monthly, projections, narrative, activity };
  const stamps = async (query = "") =>
    Promise.all(Object.values(cards).map(async (card) => (await get(card, query)).body.asOf as string));

  it("carry one stamp while nothing changes, whatever period each reads", async () => {
    db.reports = [report(daysAgo(1)), report(daysAgo(40)), report(daysAgo(200))];
    const all = await stamps();
    expect(all).toHaveLength(7);
    expect(all.every(Boolean)).toBe(true);
    expect(new Set(all).size).toBe(1);
    expect(new Set([...all, ...(await stamps("dateRange=7days&hazardType=Fire"))]).size).toBe(1);
  });

  it.each([
    ["an estimate is changed", () => { db.reports[0].estimates[0].updatedAt = NOW; }],
    ["an estimate is added", () => { db.reports[0].estimates.push({ totalIncGST: 5, updatedAt: daysAgo(300) }); }],
    ["a report is changed", () => { db.reports[1].updatedAt = NOW; }],
    ["a report is deleted", () => { db.reports.pop(); }],
    ["a save that began before the newest change is finished after it", () => { db.reports[1].updatedAt = daysAgo(1.5); }],
    ["one report takes another's place", () => { db.reports[1] = report(daysAgo(2)); }],
    ["a client is renamed", () => { db.reports[0].client!.updatedAt = NOW; }],
  ])("carry another once %s", async (_what, change) => {
    db.reports = [
      report(daysAgo(1), {
        estimates: [{ totalIncGST: 10, updatedAt: daysAgo(1) }],
        client: { name: "Ann", company: null, updatedAt: daysAgo(9) },
      }),
      report(daysAgo(2)),
    ];
    const [before] = await stamps();
    change();
    const after = await stamps();
    expect(new Set(after).size).toBe(1);
    expect(after[0]).not.toBe(before);
  });

  it.each(Object.entries(cards))("%s matches no other when a report changed as it was read", async (_name, card) => {
    db.reports = [report(daysAgo(1)), report(daysAgo(2))];
    const before = (await get(main)).body.asOf;
    db.meanwhile = () => { db.reports[0].updatedAt = NOW; };
    const during = (await get(card)).body.asOf;
    const after = (await get(main)).body.asOf;
    expect(during).toBeTruthy();
    expect([before, after]).not.toContain(during);
  });
});

it("refuses a number that isn't whole instead of rounding it", async () => {
  for (const [card, name] of [[projections, "days"], [monthly, "months"]] as const) {
    for (const bad of ["1.9", "0", "-3", "3x", "soon", "", "1e3"]) {
      expect((await get(card, `${name}=${bad}`)).status, `${name}=${bad}`).toBe(400);
    }
  }
  expect((await get(projections, "days=7")).body.projected).toHaveLength(7);
  expect((await get(projections, "days=100000")).body.projected).toHaveLength(365);
  expect((await get(monthly, "months=1000000000")).body.monthlyData).toHaveLength(60);
});

it("calls a report finished when it is, though nothing says how long it took", async () => {
  const at = daysAgo(3);
  // Made with its finish, or dated before it was made.
  db.reports = [
    report(at, { status: "COMPLETED", completionDate: at, lastEditedAt: at }),
    report(at, { status: "COMPLETED", completionDate: daysAgo(5), lastEditedAt: at }),
  ];
  expect((await get(main)).body.kpis.avgCompletion).toMatchObject({
    value: null, formatted: "No time on record", finished: 2, count: 0,
  });
  expect((await get(completion)).body.overall).toMatchObject({ avgDays: null, completedReports: 2 });
});

it("measures a change in seconds against seconds, not against nothing", async () => {
  const took = (days: number, seconds: number) =>
    report(daysAgo(days), { status: "COMPLETED", completionDate: new Date(+daysAgo(days) + seconds * 1000) });
  db.reports = [took(40, 10), took(5, 20)];
  const { avgCompletion } = (await get(main, "dateRange=30days")).body.kpis;
  expect(avgCompletion).toMatchObject({ formatted: "<0.1 hrs", change: "+100%" });
  expect(avgCompletion.note).toBeUndefined();
});

it("doesn't round an hour's work to no days", async () => {
  db.reports = [report(daysAgo(2), { status: "COMPLETED", completionDate: new Date(+daysAgo(2) + 3_600_000) })];
  const { overall } = (await get(completion)).body;
  for (const days of [overall.avgDays, overall.medianDays, overall.p95Days]) expect(days).toBeCloseTo(1 / 24, 9);
});

it("gives the same average in the file as on the page", async () => {
  // Half of 200.21 is held as a hair under 100.105.
  db.reports = [report(daysAgo(1), { totalCost: 100.21 }), report(daysAgo(2), { totalCost: 100 })];
  const shown = (await get(main)).body.kpis.avgReportValue.formatted.replace(/[^\d.]/g, "");
  expect(shown).toBe("100.11");
  const dateRange = { from: daysAgo(30).toISOString(), to: NOW.toISOString() };
  const file = async (format: string) => {
    const res = await (exportReports as Route)(
      new NextRequest("http://localhost/api/analytics/export", { method: "POST", body: JSON.stringify({ format, dateRange }) }),
    );
    return Buffer.from(await res.arrayBuffer());
  };
  expect((await file("pdf")).toString("latin1")).toContain("Average Value: $100.11");
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load((await file("excel")) as never);
  const rows = workbook.getWorksheet("Summary")!.getSheetValues() as unknown[][];
  expect(rows.find((row) => row?.[1] === "Average Report Value")?.[2]).toBe("$100.11");
});

it("keeps a long name inside the page, and explains its star", async () => {
  const name = `${"Wilhelmina ".repeat(30)}Ngāti`;
  db.users.tech = { ...db.users.tech, name: `${name} 王`, email: "tess@example.com" } as never;
  db.reports = [report(daysAgo(3), { userId: "tech" })];
  const res = await (exportReports as Route)(
    new NextRequest("http://localhost/api/analytics/export", {
      method: "POST",
      body: JSON.stringify({
        format: "pdf", userId: "tech", dateRange: { from: daysAgo(7).toISOString(), to: NOW.toISOString() },
      }),
    }),
  );
  const pdf = Buffer.from(await res.arrayBuffer()).toString("latin1");
  const printed = [...pdf.matchAll(/\(((?:[^()\\]|\\.)*)\) Tj/g)].map(([, text]) => text);
  const first = printed.findIndex((text) => text.startsWith("Reports By:"));
  expect(printed[first].length).toBeLessThan(160);
  expect(printed[first + 1]).toContain("Wilhelmina");
  expect(printed.some((text) => text.startsWith("* Some letters can't be shown"))).toBe(true);
});

it("prints in the file the hour its period stops at, and what was left out of it", async () => {
  db.users.tech = { ...db.users.tech, name: "Tess Tech", email: "tess@example.com" } as never;
  db.reports = [report(daysAgo(3), { userId: "tech", status: "COMPLETED" })];
  const body = {
    dateRange: { from: daysAgo(7).toISOString(), to: NOW.toISOString() }, range: "7days",
    timeZone: "Australia/Brisbane", userId: "tech", hazardType: "Water", status: "COMPLETED",
  };
  const file = async (format: string) => {
    const res = await (exportReports as Route)(
      new NextRequest("http://localhost/api/analytics/export", { method: "POST", body: JSON.stringify({ ...body, format }) }),
    );
    expect(res.status).toBe(200);
    return Buffer.from(await res.arrayBuffer());
  };
  const asked = [
    ["Report Period", "20 Dec 2026, 12:00 pm to 27 Dec 2026, 12:00 pm"],
    ["Time Zone", "Australia/Brisbane"],
    ["Reports By", "Tess Tech"],
    ["Hazard Type", "Water"],
    ["Status", "COMPLETED"],
  ];
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load((await file("excel")) as never);
  const rows = workbook.getWorksheet("Summary")!.getSheetValues() as unknown[][];
  expect(rows.slice(2, 7).map((row) => row.slice(1, 3))).toEqual(asked);
  const pdf = (await file("pdf")).toString("latin1");
  for (const [label, value] of asked) expect(pdf).toContain(`(${label}: ${value})`);
});
