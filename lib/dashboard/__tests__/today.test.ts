import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveHomeFocus } from "../home-focus";
import {
  countLines,
  gapLines,
  isHomeCounts,
  isInbox,
  isVisitList,
  localDay,
  nextVisit,
  nothingNeedsYou,
  type Inbox,
  type TodayVisit,
} from "../today";

const visit = (over: Partial<TodayVisit>): TodayVisit => ({
  id: "v",
  title: "Monitoring visit",
  startsAt: "2026-12-19T02:00:00Z",
  endsAt: "2026-12-19T03:00:00Z",
  status: "SCHEDULED",
  inspectionId: "job",
  propertyAddress: "1 Example Street",
  inspectionNumber: "N-1",
  ...over,
});
const counts = (over = {}) => ({
  activeJobs: 0,
  openReports: 0,
  awaitingPayment: 0,
  clients: 0,
  mayViewMoney: true,
  ...over,
});
const inbox = (over: Partial<Inbox> = {}): Inbox => ({
  data: [],
  checked: 3,
  totalActive: 3,
  skipped: 0,
  ...over,
});

describe("the local day sent to the calendar", () => {
  const zone = process.env.TZ;
  beforeEach(() => {
    process.env.TZ = "Australia/Sydney";
  });
  afterEach(() => {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });

  it("holds a visit at 08:30 Sydney time, which is still yesterday in UTC", () => {
    const at0830 = new Date("2026-12-18T21:30:00Z"); // 19 December, 08:30 in Sydney
    expect(at0830.getHours()).toBe(8); // the time zone took effect
    const { from, to } = localDay(new Date("2026-12-19T01:00:00Z")); // midday
    expect(from.toISOString()).toBe("2026-12-18T13:00:00.000Z");
    expect(to.toISOString()).toBe("2026-12-19T12:59:59.999Z");
    expect(at0830 >= from && at0830 <= to).toBe(true);
  });

  it("is an hour short on the day the clocks go forward", () => {
    const { from, to } = localDay(new Date("2026-10-04T03:00:00Z"));
    expect(to.getTime() - from.getTime() + 1).toBe(23 * 60 * 60 * 1000);
  });
});

describe("nextVisit", () => {
  const now = new Date("2026-12-19T02:30:00Z");

  it("is the earliest visit not cancelled, completed or over", () => {
    const later = visit({ id: "later", startsAt: "2026-12-19T06:00:00Z", endsAt: "2026-12-19T07:00:00Z" });
    const soon = visit({ id: "soon", startsAt: "2026-12-19T04:00:00Z", endsAt: "2026-12-19T05:00:00Z" });
    const gone = visit({ id: "gone", startsAt: "2026-12-19T00:00:00Z", endsAt: "2026-12-19T01:00:00Z" });
    const done = visit({ id: "done", status: "COMPLETED", endsAt: "2026-12-19T03:00:00Z" });
    const off = visit({ id: "off", status: "CANCELLED", endsAt: "2026-12-19T03:00:00Z" });
    expect(nextVisit([later, gone, done, off, soon], now)?.id).toBe("soon");
    expect(nextVisit([gone, done, off], now)).toBeNull();
  });

  it("keeps a visit that has started and not ended", () => {
    expect(nextVisit([visit({ id: "on" })], now)?.id).toBe("on");
  });
});

describe("countLines", () => {
  it("leads with what resolveHomeFocus picks and keeps its words and links", () => {
    const lines = countLines(counts({ activeJobs: 5, openReports: 4, awaitingPayment: 1 }));
    expect(lines[0]).toEqual(
      resolveHomeFocus({ activeInspections: 5, openReports: 4, outstandingInvoices: 1, hasAnyWork: true }),
    );
    expect(lines.map((l) => l.href)).toEqual([
      "/dashboard/inspections",
      "/dashboard/reports",
      "/dashboard/invoices",
    ]);
  });

  it("has no line for a figure of zero", () => {
    expect(countLines(counts())).toEqual([]);
  });

  it.each([false, undefined])("has no money line when mayViewMoney is %s", (mayViewMoney) => {
    expect(countLines(counts({ awaitingPayment: 3, mayViewMoney }))).toEqual([]);
  });
});

describe("gapLines", () => {
  const gap = (id: string, daysIdle: number, blocking: string[]) => ({
    inspectionId: id,
    inspectionNumber: id,
    propertyAddress: `${id} Street`,
    blocking,
    daysIdle,
  });

  it("puts the job left alone longest first, in plain words, linked to the screen that fixes it", () => {
    const lines = gapLines(inbox({ data: [gap("new", 0, ["client"]), gap("old", 9, ["loss_date", "s500", "baseline"])] }));
    expect(lines.map((l) => l.id)).toEqual(["old", "new"]);
    expect(lines[0]).toMatchObject({
      title: "old Street",
      why: "Missing: Date of loss, water category and class, baseline moisture",
      // Date of loss has no screen yet, so the link goes to the first that has.
      href: "/dashboard/inspections/old?tab=classification",
      action: "Classify",
    });
  });

  it("offers the first missing item a screen can fix, and still lists them all", () => {
    const [line] = gapLines(inbox({ data: [gap("a", 1, ["client", "s500", "baseline"])] }));
    expect(line).toMatchObject({
      why: "Missing: Customer linked to job, water category and class, baseline moisture",
      href: "/dashboard/inspections/a?tab=classification",
      action: "Classify",
    });
  });

  it("opens the job when no screen can fix any of them", () => {
    const [line] = gapLines(inbox({ data: [gap("a", 1, ["client", "loss_date"])] }));
    expect(line).toMatchObject({
      why: "Missing: Customer linked to job, date of loss",
      href: "/dashboard/inspections/a",
      action: "Open job",
    });
  });
});

describe("replies that cannot be trusted", () => {
  it("an inbox that does not say what it checked is not a reading", () => {
    expect(isInbox({ data: [] })).toBe(false);
    expect(isInbox({ data: [], checked: 0, totalActive: 0, skipped: 0 })).toBe(true);
  });
  it("a job that does not say what is missing is not a reading", () => {
    const row = { inspectionId: "i", inspectionNumber: null, propertyAddress: null, blocking: ["s500"], daysIdle: 1 };
    const reply = (data: unknown[]) => ({ data, checked: 1, totalActive: 1, skipped: 0 });
    expect(isInbox(reply([row]))).toBe(true);
    expect(isInbox(reply([{ ...row, blocking: undefined }]))).toBe(false);
    expect(isInbox(reply([{ ...row, blocking: [] }]))).toBe(false);
    expect(isInbox(reply([{ ...row, blocking: [null] }]))).toBe(false);
    expect(isInbox(reply([{ ...row, inspectionId: undefined }]))).toBe(false);
    expect(isInbox(reply([{ ...row, daysIdle: undefined }]))).toBe(false);
    expect(isInbox(reply([null]))).toBe(false);
  });
  it("a visit with no readable time is not a reading", () => {
    expect(isVisitList({ data: [visit({})] })).toBe(true);
    expect(isVisitList({ data: [visit({ endsAt: "soon" })] })).toBe(false);
    expect(isVisitList({})).toBe(false);
  });
  it("counts need every figure", () => {
    expect(isHomeCounts(counts())).toBe(true);
    expect(isHomeCounts({ activeJobs: 0 })).toBe(false);
    expect(isHomeCounts(counts({ awaitingPayment: null }))).toBe(false);
    expect(isHomeCounts(counts({ awaitingPayment: null, mayViewMoney: false }))).toBe(true);
  });
});

describe("nothingNeedsYou", () => {
  const now = new Date("2026-12-19T02:30:00Z");
  const clear = {
    visits: { state: "ready", data: [] },
    counts: { state: "ready", data: counts() },
    inbox: { state: "ready", data: inbox() },
    now,
  } as Parameters<typeof nothingNeedsYou>[0];

  it("is true only when everything was read and empty", () => {
    expect(nothingNeedsYou(clear)).toBe(true);
    // A person the inbox is not for: its refusal is not a failure.
    expect(nothingNeedsYou({ ...clear, inbox: { state: "refused" } })).toBe(true);
  });

  it.each([
    ["visits loading", { visits: { state: "loading" } }],
    ["visits failed", { visits: { state: "failed" } }],
    ["visits refused", { visits: { state: "refused" } }],
    ["a visit to come", { visits: { state: "ready", data: [visit({})] } }],
    ["counts failed", { counts: { state: "failed" } }],
    ["an active job", { counts: { state: "ready", data: counts({ activeJobs: 1 }) } }],
    ["inbox failed", { inbox: { state: "failed" } }],
    ["50 of 51 checked", { inbox: { state: "ready", data: inbox({ checked: 50, totalActive: 51 }) } }],
    ["a skipped job", { inbox: { state: "ready", data: inbox({ skipped: 1 }) } }],
  ])("is false with %s", (_name, change) => {
    expect(nothingNeedsYou({ ...clear, ...(change as object) } as typeof clear)).toBe(false);
  });
});
