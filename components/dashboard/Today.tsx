"use client";

/**
 * "Today": the first thing on the home page. The next visit, then what needs
 * this person. What it may say is decided in lib/dashboard/today.ts; this file
 * loads the sources and draws them.
 *
 * Each source loads, times out and retries on its own, so a slow or failed one
 * never hides the others. Each has its own space, sized below for the most it
 * shows, so nothing moves under a thumb when an answer arrives.
 *
 * A phone shows the visit, what needs you, then the work still open. A wide
 * screen puts the open work under the visit and what needs you beside them.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { SignInAgainButton } from "@/components/dashboard/SignInAgainButton";
import { customerErrorMessage } from "@/lib/client/customer-error-copy";
import type { ParsedApiError } from "@/lib/client/parse-api-error";
import {
  useFetchWithError,
  type UseFetchWithErrorResult,
} from "@/lib/client/useFetchWithError";
import { resolveHomeFocus } from "@/lib/dashboard/home-focus";
import { isManagerOrAdminRole } from "@/lib/dashboard/workspace-secondary-links";
import {
  checkedEveryJob,
  countLines,
  gapLines,
  isHomeCounts,
  isInbox,
  isVisitList,
  localDay,
  nextVisit,
  nothingNeedsYou,
  type HomeCounts,
  type Inbox,
  type Source,
  type TodayVisit,
} from "@/lib/dashboard/today";
import { cn } from "@/lib/utils";

/** A source that has not answered by now is shown as "Could not check". */
export const TODAY_TIMEOUT_MS = 10_000;
/** A page looked at again after this long reads everything again. */
export const TODAY_STALE_MS = 5 * 60_000;
/** More than this and the line under them opens the full list. */
const GAPS_SHOWN = 2;

const INBOX_PAGE = "/dashboard/operations/completeness-inbox";

function toSource<T, D>(
  read: UseFetchWithErrorResult<T>,
  isValid: (value: unknown) => boolean,
  pickData: (value: T) => D,
): Source<D> {
  if (read.loading) return { state: "loading" };
  if (read.error) return { state: "failed" };
  if (read.data === null) return { state: "loading" };
  return isValid(read.data)
    ? { state: "ready", data: pickData(read.data) }
    : { state: "failed" };
}

const clock = (iso: string) =>
  new Date(iso).toLocaleTimeString("en-AU", {
    hour: "numeric",
    minute: "2-digit",
  });

const primaryButton =
  "inline-flex min-h-12 items-center justify-center rounded-xl bg-brand-cta px-6 text-sm font-semibold text-white transition hover:bg-brand-cta-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2";
const textLink =
  "inline-flex min-h-11 items-center text-sm font-medium text-brand-cta underline-offset-4 hover:underline dark:text-brand-harbour-light";
const quiet = "text-sm text-brand-slate dark:text-slate-300";
const strong = "text-brand-navy dark:text-white";
const smallHeading =
  "text-sm font-semibold text-brand-slate dark:text-slate-300";

function Bar({ className }: { className: string }) {
  return (
    <div
      aria-hidden
      className={cn("animate-pulse rounded-md bg-muted", className)}
    />
  );
}

/**
 * A job with missing details needs three lines, a count two. Text that would
 * need more is cut short, so a row never grows past its place.
 */
const GAP_ROW = "h-[4.5rem]";
const COUNT_ROW = "h-14";
/** Each with its heading: two jobs and the line under them; a row a count. */
const GAPS_SPACE = "min-h-[13.25rem]";
const COUNTS_SPACE = "min-h-[11.875rem]";
const COUNTS_SPACE_STAFF = "min-h-[9.75rem]";

/** Tailwind's lg, where the card has two columns. In rem, as Tailwind has it. */
const TWO_COLUMNS = "(min-width: 64rem)";

/**
 * Whether the card shows two columns. CSS alone places the parts; this only
 * sets the order they are read and tabbed through, so it matches what is seen.
 */
function useTwoColumns(): boolean {
  const [wide, setWide] = useState(false);
  useEffect(() => {
    const query = window.matchMedia?.(TWO_COLUMNS);
    if (!query) return;
    const update = () => setWide(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return wide;
}

/** Rows the size of the ones they stand in for. */
function RowsLoading({ rows, size }: { rows: number; size: string }) {
  return (
    <>
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className={cn("flex flex-col justify-center gap-2", size)}>
          <Bar className="h-4 w-3/4" />
          <Bar className="h-3 w-1/2" />
        </div>
      ))}
    </>
  );
}

function CouldNotCheck({
  what,
  error,
  onRetry,
}: {
  what: string;
  error: ParsedApiError | null;
  onRetry: () => void;
}) {
  return (
    <div role="alert" className="py-2">
      <p className={cn("text-sm font-semibold", strong)}>
        Could not check {what}
      </p>
      <p className={cn("mt-1", quiet)}>
        {customerErrorMessage(error ?? { status: 200, message: "" })}
        {error?.eventId ? ` Error ID: ${error.eventId}` : ""}
      </p>
      <div className="mt-2 flex flex-wrap gap-2">
        {error?.status === 401 ? <SignInAgainButton /> : null}
        <Button
          type="button"
          variant="outline"
          size="touch"
          aria-label={`Retry ${what}`}
          onClick={onRetry}
        >
          Retry
        </Button>
      </div>
    </div>
  );
}

function NeedRow({
  title,
  why,
  href,
  action,
  primary,
  size,
}: {
  title: string;
  why: string;
  href: string;
  action: string;
  primary: boolean;
  size: string;
}) {
  return (
    <li className="border-t border-brand-mist first:border-t-0 dark:border-white/10">
      <Link
        href={href}
        className={cn("flex items-center justify-between gap-3", size)}
      >
        <span className="min-w-0">
          <span className={cn("block truncate text-sm font-medium", strong)}>
            {title}
          </span>
          <span className={cn("mt-0.5 line-clamp-2", quiet)}>{why}</span>
        </span>
        <span
          className={cn(
            "shrink-0 text-sm",
            primary
              ? "inline-flex min-h-11 items-center rounded-xl bg-brand-cta px-4 font-semibold text-white"
              : "font-medium text-brand-cta dark:text-brand-harbour-light",
          )}
        >
          {action}
        </span>
      </Link>
    </li>
  );
}

/** What the read covered, in one line under the jobs with missing details. */
function CoverageLine({ inbox }: { inbox: Inbox }) {
  const { checked, totalActive } = inbox;
  const said = `Checked ${checked} of ${totalActive} job${totalActive === 1 ? "" : "s"}.`;
  const line =
    inbox.data.length > 0 || !checkedEveryJob(inbox)
      ? said
      : totalActive === 0
        ? "No active jobs to check for missing details."
        : `No missing details. ${said}`;
  const more = inbox.data.length > GAPS_SHOWN || !checkedEveryJob(inbox);
  return (
    <div className="flex min-h-11 flex-wrap items-center gap-x-4">
      <p className={quiet}>{line}</p>
      {more ? (
        <Link href={INBOX_PAGE} className={textLink}>
          {inbox.data.length > GAPS_SHOWN
            ? `See all ${inbox.data.length}`
            : "Open the list"}
        </Link>
      ) : null}
    </div>
  );
}

export function Today({
  firstName,
  workspaceName,
  workspaceLoading = false,
  role,
  counts: countsRead,
  hasAnyWork,
}: {
  firstName?: string;
  workspaceName?: string;
  workspaceLoading?: boolean;
  role?: string;
  /** Shared with the figures further down, so it is read once. */
  counts: UseFetchWithErrorResult<HomeCounts>;
  /** False only when the lists loaded and hold nothing at all. */
  hasAnyWork?: boolean;
}) {
  // Set after the first paint: the day is the device's, never the server's.
  const [now, setNow] = useState<Date | null>(null);
  useEffect(() => {
    setNow(new Date());
    // A visit that has ended drops off, and the day turns over at midnight.
    const timer = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(timer);
  }, []);

  const day = now ? localDay(now) : null;
  const visitsRead = useFetchWithError<{ data: TodayVisit[] }>(
    day
      ? `/api/operations/appointments-calendar?from=${day.from.toISOString()}&to=${day.to.toISOString()}`
      : null,
    undefined,
    { timeoutMs: TODAY_TIMEOUT_MS },
  );
  // The list is for owners and managers, as its route decides.
  const mayUseInbox = isManagerOrAdminRole(role);
  const inboxRead = useFetchWithError<Inbox>(
    mayUseInbox ? "/api/operations/completeness-inbox" : null,
    undefined,
    { timeoutMs: TODAY_TIMEOUT_MS },
  );

  // A page left open must not go on saying what was true hours ago.
  const readAt = useRef(0);
  const readDay = useRef<number | null>(null);
  const dayStart = day?.from.getTime() ?? null;
  const { refetch: readVisits } = visitsRead;
  const { refetch: readCounts } = countsRead;
  const { refetch: readInbox } = inboxRead;
  useEffect(() => {
    if (dayStart === null || readDay.current === dayStart) return;
    const turnedOver = readDay.current !== null;
    readDay.current = dayStart;
    readAt.current = Date.now();
    // The visits follow the day by themselves: it is in their address.
    if (turnedOver) {
      readCounts();
      readInbox();
    }
  }, [dayStart, readCounts, readInbox]);
  useEffect(() => {
    const onShow = () => {
      if (document.visibilityState !== "visible") return;
      if (Date.now() - readAt.current < TODAY_STALE_MS) return;
      readAt.current = Date.now();
      setNow(new Date());
      readVisits();
      readCounts();
      readInbox();
    };
    document.addEventListener("visibilitychange", onShow);
    return () => document.removeEventListener("visibilitychange", onShow);
  }, [readVisits, readCounts, readInbox]);

  const visits = toSource(visitsRead, isVisitList, (d) => d.data);
  const counts = toSource(countsRead, isHomeCounts, (d) => d);
  const inbox: Source<Inbox> =
    !mayUseInbox || inboxRead.error?.status === 403
      ? { state: "refused" }
      : toSource(inboxRead, isInbox, (d) => d);

  const visit =
    visits.state === "ready" && now ? nextVisit(visits.data, now) : null;
  const gaps = useMemo(
    () =>
      inboxRead.data && isInbox(inboxRead.data) ? gapLines(inboxRead.data) : [],
    [inboxRead.data],
  );
  const shownGaps = inbox.state === "ready" ? gaps.slice(0, GAPS_SHOWN) : [];
  const lines = counts.state === "ready" ? countLines(counts.data) : [];
  const allClear =
    now !== null && nothingNeedsYou({ visits, counts, inbox, now });
  // One button stands out: the visit, else the first thing that needs doing.
  const visitLeads = visits.state === "loading" || visit !== null;
  const firstNeed =
    visitLeads || inbox.state === "loading"
      ? null
      : shownGaps.length > 0
        ? "gap"
        : "line";
  const twoColumns = useTwoColumns();
  const hasGapList = inbox.state !== "refused";
  const start = resolveHomeFocus({
    activeInspections: 0,
    openReports: 0,
    outstandingInvoices: 0,
    hasAnyWork: hasAnyWork !== false,
  });

  const visitPart = (
    <div
      key="visit"
      aria-busy={visits.state === "loading"}
      data-testid="today-visit"
      className="min-h-[11.5rem] lg:col-start-1 lg:row-start-1 lg:min-h-[10.5rem]"
    >
      <h2 className={smallHeading}>Next visit</h2>
      {visits.state === "loading" ? (
        <div className="mt-2 space-y-3">
          <Bar className="h-7 w-2/3" />
          <Bar className="h-5 w-full" />
          <Bar className="h-12 w-full rounded-xl sm:w-32" />
        </div>
      ) : visits.state !== "ready" ? (
        <CouldNotCheck
          what="today's visits"
          error={visitsRead.error}
          onRetry={visitsRead.refetch}
        />
      ) : visit ? (
        <>
          <p className={cn("mt-1 text-xl font-semibold tabular-nums", strong)}>
            <time dateTime={visit.startsAt}>{clock(visit.startsAt)}</time>
            {" to "}
            <time dateTime={visit.endsAt}>{clock(visit.endsAt)}</time>
          </p>
          <p className={cn("mt-1 text-base", strong)}>
            {visit.propertyAddress || visit.inspectionNumber || "Job"}
          </p>
          <p className={quiet}>
            {now && new Date(visit.startsAt) <= now
              ? `${visit.title}, under way`
              : visit.title}
          </p>
          <Link
            href={`/dashboard/inspections/${visit.inspectionId}`}
            className={cn(primaryButton, "mt-3 w-full sm:w-auto")}
          >
            Open job
          </Link>
        </>
      ) : (
        <>
          <p className={cn("mt-1 text-base", strong)}>No more visits today.</p>
          <Link href="/dashboard/inspections/schedule" className={textLink}>
            Job schedule
          </Link>
        </>
      )}
    </div>
  );

  const clearMessage = (
    <>
      <h2 className={cn("text-lg font-semibold", strong)}>
        {hasAnyWork === false ? start.title : "Nothing needs you right now"}
      </h2>
      <p className={cn("mb-3 mt-1", quiet)}>{start.why}</p>
      <Link href={start.href} className={primaryButton}>
        {start.label}
      </Link>
    </>
  );

  const beside =
    "lg:col-start-2 lg:row-start-1 lg:border-l lg:border-t-0 lg:pl-10 lg:pt-0";
  const divider = "border-t border-brand-mist pt-4 dark:border-white/10";

  const gapsPart = hasGapList && (
    <div
      key="gaps"
      aria-busy={inbox.state === "loading"}
      data-testid="today-gaps"
      className={cn(divider, beside, "lg:row-span-2")}
    >
      <div className={GAPS_SPACE}>
        {allClear ? clearMessage : <h2 className={smallHeading}>Needs you</h2>}
        {inbox.state === "loading" ? (
          <RowsLoading rows={GAPS_SHOWN} size={GAP_ROW} />
        ) : inbox.state !== "ready" ? (
          <CouldNotCheck
            what="jobs for missing details"
            error={inboxRead.error}
            onRetry={inboxRead.refetch}
          />
        ) : (
          <>
            {shownGaps.length > 0 && (
              <ul>
                {shownGaps.map((gap, i) => (
                  <NeedRow
                    key={gap.id}
                    {...gap}
                    size={GAP_ROW}
                    primary={firstNeed === "gap" && i === 0}
                  />
                ))}
              </ul>
            )}
            <CoverageLine inbox={inbox.data} />
          </>
        )}
      </div>
    </div>
  );

  const countsPart = (
    <div
      key="counts"
      aria-busy={counts.state === "loading"}
      data-testid="today-counts"
      className={cn(
        divider,
        hasGapList ? "lg:col-start-1 lg:row-start-2" : beside,
      )}
    >
      <div className={mayUseInbox ? COUNTS_SPACE : COUNTS_SPACE_STAFF}>
        {allClear && !hasGapList ? (
          clearMessage
        ) : (
          <>
            <h2 className={smallHeading}>Still open</h2>
            {counts.state === "loading" ? (
              <RowsLoading rows={mayUseInbox ? 3 : 2} size={COUNT_ROW} />
            ) : counts.state !== "ready" ? (
              <CouldNotCheck
                what="open jobs and reports"
                error={countsRead.error}
                onRetry={countsRead.refetch}
              />
            ) : lines.length > 0 ? (
              <ul>
                {lines.map((line, i) => (
                  <NeedRow
                    key={line.href}
                    size={COUNT_ROW}
                    title={line.title}
                    why={line.why}
                    href={line.href}
                    action={line.label}
                    primary={firstNeed === "line" && i === 0}
                  />
                ))}
              </ul>
            ) : (
              <p className={cn("py-3", quiet)}>No open jobs or reports.</p>
            )}
          </>
        )}
      </div>
    </div>
  );

  return (
    <section
      aria-labelledby="home-today-heading"
      data-testid="home-today"
      className="rounded-2xl border border-brand-mist bg-white p-4 shadow-sm sm:p-6 dark:border-white/10 dark:bg-brand-surface"
    >
      <p className={cn("min-h-5 truncate", quiet)}>
        {firstName ? `Good to see you, ${firstName}` : "Good to see you"}
        {workspaceLoading ? (
          <span role="status">{" · "}Loading workspace details</span>
        ) : workspaceName ? (
          <>
            {" · "}
            {workspaceName}
          </>
        ) : null}
      </p>
      <div className="mt-1 flex flex-wrap items-baseline justify-between gap-x-4">
        <h1
          id="home-today-heading"
          className={cn(
            "text-2xl font-semibold tracking-tight sm:text-3xl",
            strong,
          )}
        >
          Today
        </h1>
        <p className={cn("min-h-5", quiet)}>
          {now?.toLocaleDateString("en-AU", {
            weekday: "long",
            day: "numeric",
            month: "long",
          })}
        </p>
      </div>

      <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2 lg:grid-rows-[auto_1fr] lg:gap-x-10">
        {twoColumns
          ? [visitPart, countsPart, gapsPart]
          : [visitPart, gapsPart, countsPart]}
      </div>
    </section>
  );
}
