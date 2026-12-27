/**
 * One reading of the analytics filters, shared by the page, every card and the
 * export, so that no two figures on the screen answer for different reports.
 */
import { stateFromPostcode } from "@/lib/anz/postcode-state";

const DAY = 24 * 60 * 60 * 1000;
const PRESET_DAYS: Record<string, number> = {
  "7days": 7,
  "14days": 14,
  "30days": 30,
  "90days": 90,
};

export interface ReportPeriod {
  start: Date;
  end: Date;
  /** The same length of time, ending where this period starts. */
  previousStart: Date;
}

/** How far a time zone's clock is ahead of UTC at a moment. Unknown zones use the server's. */
function clockAhead(at: Date, timeZone?: string | null): number {
  const parts = {
    year: "numeric", month: "numeric", day: "numeric",
    hour: "numeric", minute: "numeric", second: "numeric", hourCycle: "h23",
  } as const;
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat("en-AU", { ...parts, timeZone: timeZone || undefined });
  } catch {
    format = new Intl.DateTimeFormat("en-AU", parts);
  }
  const part = Object.fromEntries(format.formatToParts(at).map((p) => [p.type, Number(p.value)]));
  const shown = Date.UTC(part.year, part.month - 1, part.day, part.hour, part.minute, part.second);
  return shown - Math.floor(at.getTime() / 1000) * 1000;
}

/** The moment a time zone's clock shows a time, given as if that time were UTC. */
function whenClockShows(shown: number, timeZone?: string | null): Date {
  const near = new Date(shown - clockAhead(new Date(shown), timeZone));
  return new Date(shown - clockAhead(near, timeZone));
}

const PLAIN_OR_EXACT =
  /^(\d{4})-(\d{2})-(\d{2})(T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))?$/;

/**
 * The first or last moment of a plain date where the reader is, or an exact
 * moment that says its offset. Anything else is refused, because JavaScript
 * guesses: "1" is 2001, and 30 February is 2 March.
 */
function moment(value: string, edge: "start" | "end", timeZone?: string | null): Date {
  const parts = PLAIN_OR_EXACT.exec(value);
  if (!parts) return new Date(NaN);
  const [year, month, day] = parts.slice(1, 4).map(Number);
  if (day > new Date(Date.UTC(year, month, 0)).getUTCDate()) return new Date(NaN);
  if (parts[4]) return new Date(value);
  const shown = Date.parse(`${value}T${edge === "start" ? "00:00:00.000" : "23:59:59.999"}Z`);
  return Number.isNaN(shown) ? new Date(NaN) : whenClockShows(shown, timeZone);
}

/** The same time on the reader's clock a number of days earlier, whatever daylight saving did between. */
function daysBefore(at: Date, days: number, timeZone?: string | null): Date {
  const earlier = new Date(at.getTime() - days * DAY);
  const moved = clockAhead(at, timeZone) - clockAhead(earlier, timeZone);
  return new Date(earlier.getTime() + moved);
}

/** Null when the range is unknown, or custom without two valid dates in order. */
export function reportPeriod(
  { dateRange, from, to, timeZone }: {
    dateRange: string;
    from?: string | null;
    to?: string | null;
    timeZone?: string | null;
  },
  now = new Date(),
): ReportPeriod | null {
  if (dateRange !== "custom" && dateRange !== "ytd" && !Object.hasOwn(PRESET_DAYS, dateRange)) return null;
  let start: Date;
  let end = now;
  if (from && (to || dateRange === "ytd")) {
    start = moment(from, "start", timeZone);
    if (to) end = moment(to, "end", timeZone);
  } else if (dateRange === "ytd") {
    // Midnight on 1 January where the reader is, not where the server is.
    const year = new Date(now.getTime() + clockAhead(now, timeZone)).getUTCFullYear();
    start = whenClockShows(Date.UTC(year, 0, 1), timeZone);
  } else if (Object.hasOwn(PRESET_DAYS, dateRange)) {
    start = new Date(now.getTime() - PRESET_DAYS[dateRange] * DAY);
  } else {
    return null;
  }
  const length = end.getTime() - start.getTime();
  if (Number.isNaN(length) || length < 0) return null;
  // Chosen dates are whole days, so the days before them are counted as days.
  const previousStart =
    dateRange === "custom"
      ? daysBefore(start, Math.max(1, Math.round((length + 1) / DAY)), timeZone)
      : new Date(start.getTime() - length);
  return { start, end, previousStart };
}

/**
 * How many days an average is over: the days a preset names, or every calendar
 * day of the period, today included.
 */
export function daysInPeriod(
  dateRange: string,
  { start, end }: ReportPeriod,
  dayOf: (at: Date) => Date,
): number {
  if (end.getTime() - start.getTime() === PRESET_DAYS[dateRange] * DAY) return PRESET_DAYS[dateRange];
  return calendarDaysIn({ start, end }, dayOf);
}

/** How many calendar days the period touches, its first and last included. */
export function calendarDaysIn(
  { start, end }: Pick<ReportPeriod, "start" | "end">,
  dayOf: (at: Date) => Date,
): number {
  return Math.round((dayOf(end).getTime() - dayOf(start).getTime()) / DAY) + 1;
}

/** The period in words, such as "Last 14 days". */
export function periodLabel(dateRange: string, { start, end }: ReportPeriod): string {
  if (dateRange === "ytd") return "Year to date";
  const days = Math.round((end.getTime() - start.getTime()) / DAY);
  if (Object.hasOwn(PRESET_DAYS, dateRange)) return `Last ${PRESET_DAYS[dateRange]} days`;
  return days === 1 ? "The chosen day" : `The chosen ${days} days`;
}

/**
 * The calendar day of a moment where the reader is, as a local date. The server
 * keeps UTC, where a report made before 10 am in Brisbane is still yesterday's.
 * An unknown time zone falls back to the server's.
 */
export function calendarDay(timeZone?: string | null): (at: Date) => Date {
  let format: Intl.DateTimeFormat;
  const parts = { year: "numeric", month: "numeric", day: "numeric" } as const;
  try {
    format = new Intl.DateTimeFormat("en-AU", { ...parts, timeZone: timeZone || undefined });
  } catch {
    format = new Intl.DateTimeFormat("en-AU", parts);
  }
  return (at) => {
    const part = Object.fromEntries(format.formatToParts(at).map((p) => [p.type, Number(p.value)]));
    return new Date(part.year, part.month - 1, part.day);
  };
}

/** A calendar day as YYYY-MM-DD. */
export function dayKey(day: Date): string {
  const two = (n: number) => String(n).padStart(2, "0");
  return `${day.getFullYear()}-${two(day.getMonth() + 1)}-${two(day.getDate())}`;
}

/**
 * The filters every analytics request sends. The period goes as two exact
 * moments, so that every card answers for the same one, and so that a custom
 * range and the year begin at midnight where the reader is.
 */
export function analyticsQuery(filters: {
  dateRange: string;
  customFrom?: string;
  customTo?: string;
  userId?: string;
  hazardType?: string;
  status?: string;
}, now = new Date()): Record<string, string> {
  const { dateRange, customFrom, customTo, userId, hazardType, status } = filters;
  const chosen = dateRange === "custom" ? { from: customFrom, to: customTo } : {};
  const period = reportPeriod({ dateRange, ...chosen }, now);
  return Object.fromEntries(
    Object.entries({
      dateRange,
      from: period?.start.toISOString(),
      to: period?.end.toISOString(),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      userId,
      hazardType,
      status,
    }).filter((entry): entry is [string, string] => Boolean(entry[1])),
  );
}

/**
 * What a report is worth: its latest estimate, or the cost recorded on it when
 * the estimate has no total. An estimate revised to $0 is worth $0.
 */
export function reportRevenue(report: {
  estimates?: Array<{ totalIncGST: number | null }> | null;
  totalCost?: number | null;
}): number {
  return report.estimates?.[0]?.totalIncGST ?? report.totalCost ?? 0;
}

/**
 * When a report was finished, or null while it isn't. An edit to a draft
 * finishes nothing; an approved or completed report with no completion date of
 * its own falls back to its last change.
 */
export function reportCompletedAt(report: {
  status: string;
  completionDate: Date | null;
  updatedAt: Date;
}): Date | null {
  if (report.completionDate) return report.completionDate;
  return report.status === "COMPLETED" || report.status === "APPROVED"
    ? report.updatedAt
    : null;
}

/**
 * The one event a report shows in recent activity, and when it happened: its
 * completion, else its last change, else its creation. Saving a new report
 * touches it more than once, so a change within a minute isn't one.
 */
export function reportEvent(
  report: Parameters<typeof reportCompletedAt>[0] & { createdAt: Date },
): { type: "completed" | "updated" | "created"; at: Date } {
  const completed = reportCompletedAt(report);
  if (completed) return { type: "completed", at: completed };
  return report.updatedAt.getTime() - report.createdAt.getTime() > 60_000
    ? { type: "updated", at: report.updatedAt }
    : { type: "created", at: report.createdAt };
}

/**
 * Percentage change, up or down in the direction the figure moved. A period of
 * credits is below zero, so the change is measured against its size. From
 * nothing there is no percentage: 100 either way stands for it.
 */
export function changePercent(current: number, previous: number): number {
  if (previous === 0) return Math.sign(current) * 100;
  return ((current - previous) / Math.abs(previous)) * 100;
}

interface ClientOnReport {
  clientId: string | null;
  clientName: string | null;
  client: { name: string | null; company?: string | null } | null;
}

/**
 * Names each report's client so that two clients with the same name stay two.
 * The company tells them apart, or else the end of the client's id. A name
 * typed on a report without choosing a client isn't assumed to be either.
 */
export function clientNamer(reports: ClientOnReport[]): (report: ClientOnReport) => string {
  const nameOf = (r: ClientOnReport) => r.client?.name || r.clientName || "Unknown";
  const companyOf = (r: ClientOnReport) => r.client?.company?.trim() || null;
  const sameName = new Map<string, Map<string | null, string | null>>();
  for (const r of reports) {
    const clients = sameName.get(nameOf(r)) ?? new Map<string | null, string | null>();
    clients.set(r.clientId, companyOf(r));
    sameName.set(nameOf(r), clients);
  }
  return (r) => {
    const name = nameOf(r);
    const clients = sameName.get(name);
    if (!clients || clients.size < 2) return name;
    if (!r.clientId) return `${name} (no client chosen)`;
    const company = companyOf(r);
    const shared = [...clients.values()].filter((other) => other === company).length > 1;
    return `${name} (${company && !shared ? company : `client ${r.clientId.slice(-6)}`})`;
  };
}

/** Hours from creation to completion, or null if unfinished or dated before it began. */
export function turnaroundHours(
  report: Parameters<typeof reportCompletedAt>[0] & { createdAt: Date },
): number | null {
  const completed = reportCompletedAt(report);
  if (!completed) return null;
  const hours = (completed.getTime() - report.createdAt.getTime()) / (60 * 60 * 1000);
  return hours > 0 ? hours : null;
}

/** How each hazard the filter names can begin where it is stored. */
export const NAMED_HAZARDS: Record<string, string[]> = {
  Water: ["water"],
  Fire: ["fire"],
  Mould: ["mould", "mold"],
  Storm: ["storm"],
};

/**
 * One name for a hazard however it was stored: "WATER", "water damage" and
 * "Water" are the same, and are what the filter calls Water.
 */
export function hazardName(stored: string | null | undefined): string {
  const words = (stored ?? "").replace(/[_\s]+/g, " ").trim().toLowerCase();
  const named = Object.entries(NAMED_HAZARDS).find(([, starts]) =>
    starts.some((start) => words.startsWith(start)),
  );
  return named?.[0] ?? (words ? words[0].toUpperCase() + words.slice(1) : "Other");
}

const STATES: Record<string, string> = {
  "new south wales": "NSW",
  victoria: "VIC",
  queensland: "QLD",
  "western australia": "WA",
  "south australia": "SA",
  tasmania: "TAS",
  "northern territory": "NT",
  "australian capital territory": "ACT",
};
const STATE_AT_END = new RegExp(
  `\\b(${[...Object.values(STATES), ...Object.keys(STATES)].join("|")})[\\s,.]*(?:\\d{4})?[\\s,.]*$`,
  "i",
);
/** The country, but not the end of Western or South Australia. */
const COUNTRY_AT_END = /(?<!\b(?:western|south)\s*)[\s,.]+(?:Australia|AUS?)[\s,.]*$/i;
/** Localities named after the queen, not the state. Port Victoria is in South Australia. */
const VICTORIA_LOCALITY = /\b(?:mount|mt\.?|port|lake)\s+victoria[\s,.\d]*$/i;

/**
 * The state a job is in. An address names it at the end, beside the postcode:
 * a state earlier on is a street or suburb (Victoria Street, Brisbane QLD).
 * Without one, an Australian business's postcode decides, the address's own
 * before the one stored beside it, which can be out of date. A New Zealand
 * postcode can match an Australian one, so it never does. Mount Victoria names
 * no state: only its postcode can.
 */
export function reportState(report: {
  propertyAddress: string | null;
  propertyPostcode: string | null;
  country?: string | null;
}): string | null {
  const address = (report.propertyAddress ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(COUNTRY_AT_END, "");
  const named = address.match(STATE_AT_END)?.[1].toLowerCase();
  if (named && !VICTORIA_LOCALITY.test(address)) return STATES[named] ?? named.toUpperCase();
  if ((report.country ?? "AU") !== "AU") return null;
  return (
    stateFromPostcode(address.match(/\b(\d{4})[\s,.]*$/)?.[1]) ??
    stateFromPostcode(report.propertyPostcode) ??
    null
  );
}
