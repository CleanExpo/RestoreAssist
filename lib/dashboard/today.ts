/**
 * What the home page's "Today" may say, worked out from the three sources it
 * reads. Pure: no clock, no fetch. It adds no rule of its own for open, unpaid
 * or missing; those belong to resolveHomeFocus, home-counts and the
 * completeness inbox.
 */

import { resolveHomeFocus, type HomeFocus } from "./home-focus";
import {
  completenessBlockerAction,
  completenessBlockerHasFix,
  completenessBlockerHref,
  completenessBlockerLabel,
} from "./completeness-blocker-links";

export type HomeCounts = {
  activeJobs: number;
  openReports: number;
  /** null for a user who may not see money (RA-8494). */
  awaitingPayment: number | null;
  clients: number;
  mayViewMoney?: boolean;
};

export type TodayVisit = {
  id: string;
  title: string;
  startsAt: string;
  endsAt: string;
  status: string;
  inspectionId: string;
  propertyAddress: string | null;
  inspectionNumber: string | null;
};

export type InboxGap = {
  inspectionId: string;
  inspectionNumber: string | null;
  propertyAddress: string | null;
  blocking: string[];
  daysIdle: number;
};

export type Inbox = {
  data: InboxGap[];
  checked: number;
  totalActive: number;
  skipped: number;
};

/** A source as the page sees it. "refused" is a deliberate no, not a failure. */
export type Source<T> =
  | { state: "loading" }
  | { state: "failed" }
  | { state: "refused" }
  | { state: "ready"; data: T };

const isCount = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 0;

export function isHomeCounts(value: unknown): value is HomeCounts {
  const counts = value as Partial<HomeCounts> | null;
  const withheld =
    counts?.mayViewMoney === false && counts?.awaitingPayment === null;
  return (
    isCount(counts?.activeJobs) &&
    isCount(counts?.openReports) &&
    (withheld || isCount(counts?.awaitingPayment)) &&
    isCount(counts?.clients)
  );
}

const isGap = (row: Partial<InboxGap> | null): boolean =>
  typeof row?.inspectionId === "string" &&
  isCount(row.daysIdle) &&
  Array.isArray(row.blocking) &&
  row.blocking.length > 0 &&
  row.blocking.every((item) => typeof item === "string");

/**
 * A reply that does not say what it checked cannot be read as "all clear", nor
 * can a job that does not say what is missing.
 */
export function isInbox(value: unknown): value is Inbox {
  const inbox = value as Partial<Inbox> | null;
  return (
    Array.isArray(inbox?.data) &&
    inbox.data.every(isGap) &&
    isCount(inbox?.checked) &&
    isCount(inbox?.totalActive) &&
    isCount(inbox?.skipped)
  );
}

/** A visit whose times cannot be read is a failed read, never "no visits". */
export function isVisitList(value: unknown): value is { data: TodayVisit[] } {
  const visits = (value as { data?: unknown } | null)?.data;
  return (
    Array.isArray(visits) &&
    visits.every(
      (v: Partial<TodayVisit> | null) =>
        !Number.isNaN(Date.parse(v?.startsAt ?? "")) &&
        !Number.isNaN(Date.parse(v?.endsAt ?? "")),
    )
  );
}

/** First and last moment of the day `now` falls in, on this device's clock. */
export function localDay(now: Date): { from: Date; to: Date } {
  const from = new Date(now);
  from.setHours(0, 0, 0, 0);
  const to = new Date(now);
  to.setHours(23, 59, 59, 999);
  return { from, to };
}

/** The earliest visit still to be done: not cancelled, completed or over. */
export function nextVisit(visits: TodayVisit[], now: Date): TodayVisit | null {
  const left = visits.filter(
    (v) =>
      v.status !== "CANCELLED" &&
      v.status !== "COMPLETED" &&
      new Date(v.endsAt).getTime() > now.getTime(),
  );
  left.sort(
    (a, b) => new Date(a.startsAt).getTime() - new Date(b.startsAt).getTime(),
  );
  return left[0] ?? null;
}

/**
 * The jobs, reports and money lines, in the order resolveHomeFocus ranks them.
 * Each line is its answer for that one figure, so the words, the links and the
 * order have one owner.
 */
export function countLines(counts: HomeCounts): HomeFocus[] {
  const left = {
    activeInspections: counts.activeJobs,
    openReports: counts.openReports,
    outstandingInvoices:
      counts.mayViewMoney === true ? (counts.awaitingPayment ?? 0) : 0,
  };
  const lines: HomeFocus[] = [];
  for (const figure of [
    "activeInspections",
    "openReports",
    "outstandingInvoices",
  ] as const) {
    if (left[figure] === 0) continue;
    lines.push(resolveHomeFocus({ ...left, hasAnyWork: true }));
    left[figure] = 0;
  }
  return lines;
}

export type GapLine = {
  id: string;
  title: string;
  why: string;
  href: string;
  action: string;
};

/** Jobs with missing details, the one left alone longest first. */
export function gapLines(inbox: Inbox): GapLine[] {
  return [...inbox.data]
    .sort((a, b) => b.daysIdle - a.daysIdle)
    .map((gap) => {
      const missing = gap.blocking
        .map(completenessBlockerLabel)
        .map((label, i) =>
          i === 0 ? label : label.charAt(0).toLowerCase() + label.slice(1),
        );
      // The first thing a screen on the job can fix; else the job itself.
      const fix = gap.blocking.find(completenessBlockerHasFix) ?? gap.blocking[0];
      return {
        id: gap.inspectionId,
        title: gap.propertyAddress || gap.inspectionNumber || "Job",
        why: `Missing: ${missing.join(", ")}`,
        href: completenessBlockerHref(gap.inspectionId, fix),
        action: completenessBlockerAction(fix),
      };
    });
}

export function checkedEveryJob(inbox: Inbox): boolean {
  return inbox.skipped === 0 && inbox.checked >= inbox.totalActive;
}

/**
 * "Nothing needs you right now" is allowed only when every source that applies
 * to this person was read, all came back empty, and every active job was
 * checked.
 */
export function nothingNeedsYou(sources: {
  visits: Source<TodayVisit[]>;
  counts: Source<HomeCounts>;
  inbox: Source<Inbox>;
  now: Date;
}): boolean {
  const { visits, counts, inbox, now } = sources;
  return (
    visits.state === "ready" &&
    nextVisit(visits.data, now) === null &&
    counts.state === "ready" &&
    countLines(counts.data).length === 0 &&
    (inbox.state === "refused" ||
      (inbox.state === "ready" &&
        inbox.data.data.length === 0 &&
        checkedEveryJob(inbox.data)))
  );
}
