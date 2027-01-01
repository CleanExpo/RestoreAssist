import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clientReportPdfData, toClientReportView } from "@/lib/portal/client-report-view";
import {
  analyticsQuery,
  calendarDay,
  cents,
  changePercent,
  clientNamer,
  dayKey,
  isDueDate,
  periodLabel,
  reportCompletedAt,
  reportEvent,
  shownCompletionDate,
  reportPeriod,
  reportRevenue,
  reportState,
  shortMoney,
  turnaroundHours,
} from "@/lib/analytics/report-period";

const DAY = 24 * 60 * 60 * 1000;
const now = new Date("2026-12-27T02:00:00Z");

describe("reportPeriod", () => {
  it.each([["7days", 7], ["14days", 14], ["30days", 30], ["90days", 90]])(
    "%s is %i days, compared with the same length before it",
    (dateRange, days) => {
      const period = reportPeriod({ dateRange }, now)!;
      expect(now.getTime() - period.start.getTime()).toBe(days * DAY);
      expect(period.start.getTime() - period.previousStart.getTime()).toBe(days * DAY);
      expect(periodLabel(dateRange, period)).toBe(`Last ${days} days`);
    },
  );

  it("runs from 1 January for the year to date", () => {
    expect(reportPeriod({ dateRange: "ytd" }, now)!.start).toEqual(new Date(2026, 0, 1));
  });

  // Whatever clock the server keeps: a year and a plain date begin at midnight
  // where the reader is.
  describe.each(["UTC", "Australia/Brisbane", "America/Los_Angeles"])("on a server in %s", (server) => {
    const before = process.env.TZ;
    beforeAll(() => void (process.env.TZ = server));
    afterAll(() => {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    });

    it.each([
      ["UTC", "2026-01-01T00:00:00.000Z"],
      ["Australia/Brisbane", "2025-12-31T14:00:00.000Z"],
      ["Australia/Sydney", "2025-12-31T13:00:00.000Z"],
      ["America/Los_Angeles", "2026-01-01T08:00:00.000Z"],
    ])("the year in %s starts at %s", (timeZone, start) => {
      expect(reportPeriod({ dateRange: "ytd", timeZone }, now)!.start.toISOString()).toBe(start);
    });

    it("is already next year where the reader is", () => {
      const newYear = new Date("2026-12-31T20:00:00Z"); // 6 am on 1 January in Brisbane
      expect(
        reportPeriod({ dateRange: "ytd", timeZone: "Australia/Brisbane" }, newYear)!.start.toISOString(),
      ).toBe("2026-12-31T14:00:00.000Z");
    });

    it("reads plain dates across a clock change", () => {
      const period = reportPeriod({
        dateRange: "custom", from: "2026-10-04", to: "2026-10-04", timeZone: "Australia/Sydney",
      })!;
      expect(period.start.toISOString()).toBe("2026-10-03T14:00:00.000Z");
      expect(period.end.toISOString()).toBe("2026-10-04T12:59:59.999Z");
    });
  });

  it("covers the whole of a custom range's last day", () => {
    const period = reportPeriod({ dateRange: "custom", from: "2026-12-01", to: "2026-12-05" }, now)!;
    expect(period.start).toEqual(new Date(2026, 11, 1));
    expect(period.end).toEqual(new Date(2026, 11, 5, 23, 59, 59, 999));
    expect(periodLabel("custom", period)).toBe("The chosen 5 days");
  });

  it("compares a custom range with the same whole days before it, to the midnight", () => {
    const sent = { dateRange: "custom", from: "2026-11-30T14:00:00.000Z", to: "2026-12-05T13:59:59.999Z" };
    expect(reportPeriod({ ...sent, timeZone: "Australia/Brisbane" })!.previousStart).toEqual(
      new Date("2026-11-25T14:00:00.000Z"),
    );
  });

  it("compares chosen hours with as many hours, not a whole day", () => {
    const sent = { dateRange: "custom", from: "2026-12-05T09:00:00.000Z", to: "2026-12-05T13:00:00.000Z" };
    expect(reportPeriod({ ...sent, timeZone: "UTC" })!.previousStart).toEqual(new Date("2026-12-05T05:00:00.000Z"));
  });

  it("keeps to midnight when daylight saving starts in between", () => {
    // Sydney's clocks went forward on 4 October 2026: 5 to 8 October, against 1 to 4.
    const sent = { dateRange: "custom", from: "2026-10-04T13:00:00.000Z", to: "2026-10-08T12:59:59.999Z" };
    expect(reportPeriod({ ...sent, timeZone: "Australia/Sydney" })!.previousStart).toEqual(
      new Date("2026-09-30T14:00:00.000Z"),
    );
  });

  it.each([
    { dateRange: "custom" },
    { dateRange: "custom", from: "2026-12-01" },
    { dateRange: "custom", from: "2026-12-05", to: "2026-12-01" },
    { dateRange: "custom", from: "soon", to: "later" },
    { dateRange: "custom", from: "2026-02-01", to: "2026-02-30" },
    { dateRange: "custom", from: "2026-02-30T00:00:00.000Z", to: "2026-03-05T00:00:00.000Z" },
    { dateRange: "custom", from: "2026-2-01", to: "2026-03-01" },
    { dateRange: "custom", from: "1", to: "2" },
    { dateRange: "custom", from: "2026-12-01T00:00:00", to: "2026-12-05T00:00:00" },
    { dateRange: "custom", from: "2026-13-01", to: "2027-01-01" },
    { dateRange: "fortnight" },
    { dateRange: "fortnight", from: "2026-12-01", to: "2026-12-05" },
    { dateRange: "constructor" },
    { dateRange: "7days", from: "2026-01-01", to: "2026-01-31" },
    { dateRange: "30days", from: "2026-12-20", to: "2026-12-27" },
    { dateRange: "ytd", from: "2024-01-01", to: "2026-12-27" },
    { dateRange: "ytd", from: "2026-04-01", to: "2026-12-27" },
    { dateRange: "ytd", from: "2026-01-01T01:00:00.000Z", to: "2026-12-27T02:00:00.000Z", timeZone: "UTC" },
    // One end alone, whatever the range.
    { dateRange: "7days", from: "2026-12-20T02:00:00.000Z" },
    { dateRange: "30days", to: "2026-12-27" },
    { dateRange: "ytd", from: "2026-01-01" },
    { dateRange: "custom", from: "", to: "" },
    { dateRange: "7days", from: "", to: "" },
  ])("refuses %o instead of quietly using another range", (filters) => {
    expect(reportPeriod(filters, now)).toBeNull();
  });

  it("reads back what the page sends as the same range", () => {
    const sent = analyticsQuery({ dateRange: "custom", customFrom: "2026-12-01", customTo: "2026-12-05", status: "" });
    expect(reportPeriod(sent as { dateRange: string })).toEqual(
      reportPeriod({ dateRange: "custom", from: "2026-12-01", to: "2026-12-05" }),
    );
    expect(sent).not.toHaveProperty("status");
    expect(sent).not.toHaveProperty("userId");
  });

  it.each(["14days", "ytd"])("sends one pair of moments for %s, so every card answers for the same one", (dateRange) => {
    const sent = analyticsQuery({ dateRange }, now) as { dateRange: string };
    const later = new Date(now.getTime() + 60_000);
    expect(reportPeriod(sent, later)).toEqual(reportPeriod({ dateRange }, now));
  });
});

it("doesn't call part of a day 0 days", () => {
  const hour = { dateRange: "custom", from: "2026-12-01T01:00:00.000Z", to: "2026-12-01T02:00:00.000Z" };
  expect(periodLabel("custom", reportPeriod(hour)!)).toBe("Part of a day");
});

it.each([
  [25, "$25"], [0, "$0"], [0.4, "$0.40"], [999, "$999"], [1000, "$1.0K"], [12_440, "$12.4K"], [-25, "-$25"], [-1500, "-$1.5K"],
])("writes %d in few characters as %s", (amount, shown) => {
  expect(shortMoney(amount)).toBe(shown);
});

it.each([
  [2.01 / 2, 1.01],
  [-2.01 / 2, -1.01],
  [1.004, 1],
  [0.1 + 0.2, 0.3],
  [-0.0000001, 0],
  [123456789.125, 123456789.13],
])("rounds %s to the cent as %s", (amount, shown) => {
  expect(cents(amount)).toBe(shown);
});

describe("calendarDay", () => {
  const morning = new Date("2026-11-30T22:00:00Z"); // 8 am on 1 December in Brisbane
  it("uses the reader's day, not the server's", () => {
    expect(dayKey(calendarDay("Australia/Brisbane")(morning))).toBe("2026-12-01");
    expect(dayKey(calendarDay("UTC")(morning))).toBe("2026-11-30");
  });
  it("falls back when the time zone is unknown", () => {
    expect(dayKey(calendarDay("Nowhere/Real")(morning))).toBe(dayKey(calendarDay()(morning)));
  });
});

describe("completion", () => {
  const createdAt = new Date("2026-12-01T00:00:00Z");
  const lastEditedAt = new Date("2026-12-02T00:00:00Z");
  const report = (status: string, completionDate: Date | null = null) => ({
    status, completionDate, createdAt, lastEditedAt,
    // An export or a background save, long after anyone worked on it.
    updatedAt: new Date("2026-12-20T00:00:00Z"),
  });
  it("doesn't count an edited draft as finished", () => {
    expect(reportCompletedAt(report("DRAFT"))).toBeNull();
    expect(turnaroundHours(report("PENDING"))).toBeNull();
    // The day it was due has gone by, and it is still a draft.
    expect(reportCompletedAt(report("DRAFT", lastEditedAt))).toBeNull();
  });
  it("counts completed and approved reports, from their own date when they have one", () => {
    expect(turnaroundHours(report("APPROVED"))).toBe(24);
    expect(turnaroundHours(report("COMPLETED", new Date("2026-12-01T06:00:00Z")))).toBe(6);
    // Saved as completed and never worked on since: it was finished when made.
    expect(reportCompletedAt({ ...report("COMPLETED"), lastEditedAt: null })).toEqual(createdAt);
  });
  it("doesn't take the day the work was due for the day it was finished", () => {
    // Due on the 25th, last saved on the 20th: the day going by finished nothing.
    expect(reportCompletedAt(report("COMPLETED", new Date("2026-12-25T00:00:00Z")))).toEqual(lastEditedAt);
    expect(isDueDate(new Date(Date.now() + 86_400_000), new Date())).toBe(true);
    // A save stamps the date a moment before the row is written.
    expect(isDueDate(new Date("2026-12-20T00:00:01Z"), new Date("2026-12-20T00:00:00Z"))).toBe(false);
  });
  it("doesn't move the finish to the due date when a later save comes after it", () => {
    const due = new Date("2026-12-25T00:00:00Z");
    for (const later of ["2026-12-26T09:00:00Z", "2027-01-20T09:00:00Z"]) {
      expect(reportCompletedAt({ ...report("COMPLETED", due), updatedAt: new Date(later) })).toEqual(lastEditedAt);
    }
  });
  it("shows a report as finished, changed or made", () => {
    expect(reportEvent(report("COMPLETED"))).toEqual({ type: "completed", at: lastEditedAt });
    // Someone's own edit, not the background save after it.
    expect(reportEvent(report("DRAFT"))).toEqual({ type: "updated", at: lastEditedAt });
    expect(reportEvent({ ...report("DRAFT"), lastEditedAt: null, updatedAt: createdAt }))
      .toEqual({ type: "created", at: createdAt });
  });
});

describe("reportState", () => {
  it.each([
    ["1 Victoria Street, Brisbane QLD 4000", null, "AU", "QLD"],
    ["5 Wattle Street, Hobart TAS 7000", null, "AU", "TAS"],
    ["5 Wattle Street, Hobart", "7000", "AU", "TAS"],
    ["12 Queensland Ave, Perth, Western Australia 6000, Australia", null, "AU", "WA"],
    ["1 Victoria Street, Brisbane 4000", null, null, "QLD"],
    ["3 Queen Street, Auckland 1010", "1010", "NZ", null],
    ["9 Unknown Road", null, "AU", null],
    ["4 Station Street, Mount Victoria 2786", null, "AU", "NSW"],
    ["4 Station Street, Victoria", null, "AU", "VIC"],
    ["4 Station Street, Mt Victoria", "2786", "AU", "NSW"],
    ["4 Station Street, Mount Victoria", null, "AU", null],
    ["4 Station Street, Mount Victoria, Victoria", null, "AU", "VIC"],
    ["1 Collins Street, Melbourne Victoria 2000", null, "AU", "VIC"],
    ["1 Collins Street, Melbourne VIC 2000", null, "AU", "VIC"],
    ["1 Queen Street, Brisbane QLD 4000 AU", null, "AU", "QLD"],
    ["1 Queen Street, Brisbane 4000 AU", null, "AU", "QLD"],
    ["1 Hay Street, Perth, Western  Australia", null, "AU", "WA"],
    ["1 King William Street, Adelaide, South Australia 5000, AUS", null, "AU", "SA"],
    ["2 Kent Terrace, Mount Victoria 6011", "6011", "NZ", null],
    // The address wins over a postcode left behind by an earlier address.
    ["1 Collins Street, Melbourne, Victoria", "2000", "AU", "VIC"],
    ["1 Collins Street, Melbourne, Victoria 3000", "2000", "AU", "VIC"],
    ["1 Queen Street, Brisbane, Queensland", "2000", "AU", "QLD"],
    ["1 Queen Street, Brisbane 4000", "2000", "AU", "QLD"],
    [null, null, "AU", null],
  ])("puts %s (%s, %s) in %s", (propertyAddress, propertyPostcode, country, state) => {
    expect(reportState({ propertyAddress, propertyPostcode, country })).toBe(state);
  });
});

describe("clientNamer", () => {
  const typed = (clientName: string) => ({ clientId: null, clientName, client: null });
  const chosen = (clientId: string, name: string, company: string | null = null) => ({
    clientId, clientName: name, client: { name, company },
  });
  it.each([
    ["a name that looks like a made-up label", [chosen("a1", "Pat", "East"), chosen("b2", "Pat", "West"), typed("Pat (East)")]],
    ["ids that end alike", [chosen("x-123456", "Pat"), chosen("y-123456", "Pat"), typed("Pat (client 123456)")]],
    ["one company twice", [chosen("a1", "Pat", "East"), chosen("b2", "Pat", "East"), typed("Pat"), typed("Pat (no client chosen)")]],
  ])("never gives two clients one name: %s", (_what, reports) => {
    const nameOf = clientNamer(reports);
    const names = reports.map(nameOf);
    expect(new Set(names).size).toBe(reports.length);
    // A name nobody shares stays as it is, and the order read in changes nothing.
    for (const r of reports.filter((r) => r.clientName !== "Pat")) expect(nameOf(r)).toBe(r.clientName);
    expect(reports.map(clientNamer([...reports].reverse()))).toEqual(names);
  });
  it("keeps one client one, whatever was typed on each report", () => {
    const reports = [chosen("a1", "Pat"), { ...chosen("a1", "Pat"), clientName: "Patrick" }];
    expect(reports.map(clientNamer(reports))).toEqual(["Pat", "Pat"]);
  });
});

describe("changePercent", () => {
  it.each([[0.1 + 0.2 - 0.3, 0, 0], [0, 0.1 + 0.2 - 0.3, 0], [5, 0, 100], [-5, 0, -100], [10_040, 10_000, 0.4]])(
    "from %d to %d",
    (now, before, change) => expect(changePercent(now, before)).toBeCloseTo(change, 9),
  );
});

describe("reportRevenue", () => {
  it("takes the latest estimate, and the recorded cost only when it has no total", () => {
    expect(reportRevenue({ estimates: [{ totalIncGST: 0 }], totalCost: 700 })).toBe(0);
    expect(reportRevenue({ estimates: [{ totalIncGST: null }], totalCost: 700 })).toBe(700);
    expect(reportRevenue({ estimates: [], totalCost: null })).toBe(0);
  });
});

describe("shownCompletionDate", () => {
  const past = new Date(Date.now() - 86_400_000);
  const future = new Date(Date.now() + 86_400_000);
  it.each([
    ["COMPLETED", past, past],
    ["ARCHIVED", past, past],
    // When it is due isn't when it was finished.
    ["COMPLETED", future, null],
    // Reopened: it isn't finished.
    ["DRAFT", past, null],
    ["PENDING", past, null],
    ["COMPLETED", null, null],
  ])("%s with %s shows %s", (status, completionDate, shown) => {
    expect(shownCompletionDate({ status, completionDate, updatedAt: new Date() })).toBe(shown);
  });
  it("never shows a due date that has gone by as the day it was finished", () => {
    const worked = new Date(Date.now() - 3 * 86_400_000);
    expect(shownCompletionDate({ status: "COMPLETED", completionDate: past, updatedAt: worked })).toBeNull();
    // A background save since then finished nothing.
    expect(
      shownCompletionDate({ status: "COMPLETED", completionDate: past, lastEditedAt: worked, updatedAt: new Date() }),
    ).toBeNull();
  });
  it.each([
    ["DRAFT", past, null],
    ["COMPLETED", past, past],
    // Still to come: the PDF says it is expected then.
    ["DRAFT", future, future],
  ])("gives a client's %s report with %s the date %s", (status, completionDate, shown) => {
    const view = toClientReportView({ id: "r1", status, completionDate, updatedAt: new Date() } as never);
    expect(clientReportPdfData(view).completionDate).toEqual(shown);
  });
});
