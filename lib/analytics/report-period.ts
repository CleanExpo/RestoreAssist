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

/**
 * How far a time zone's clock is ahead of UTC at a moment. Without a zone, or
 * with one this computer doesn't know, the clock is the one where this runs:
 * the reader's in the browser, UTC on the server. Refusing it instead would
 * leave a reader whose browser gives an unusual name with no page at all.
 */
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

/**
 * Null when the range is unknown, when only one end of it is given, or when the
 * two given aren't what the range names: dates in order, a preset's own length,
 * or a year from its first midnight where the reader is.
 */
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
  const yearOf = (at: Date) => new Date(at.getTime() + clockAhead(at, timeZone)).getUTCFullYear();
  if ((from ?? null) !== null || (to ?? null) !== null) {
    if (!from || !to) return null;
    start = moment(from, "start", timeZone);
    end = moment(to, "end", timeZone);
    if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return null;
    // Two moments that aren't the length the range names would be labelled with
    // a period they don't cover.
    const named = PRESET_DAYS[dateRange];
    const asked = end.getTime() - start.getTime();
    if (named && asked !== named * DAY) return null;
    if (dateRange === "ytd" && +start !== +whenClockShows(Date.UTC(yearOf(end), 0, 1), timeZone)) return null;
  } else if (dateRange === "ytd") {
    // Midnight on 1 January where the reader is, not where the server is.
    start = whenClockShows(Date.UTC(yearOf(now), 0, 1), timeZone);
  } else if (Object.hasOwn(PRESET_DAYS, dateRange)) {
    start = new Date(now.getTime() - PRESET_DAYS[dateRange] * DAY);
  } else {
    return null;
  }
  const length = end.getTime() - start.getTime();
  if (Number.isNaN(length) || length < 0) return null;
  // Whole days are compared with as many days before them, whatever daylight
  // saving did. Chosen hours are compared with as many hours.
  const midnight = (at: Date) => (at.getTime() + clockAhead(at, timeZone)) % DAY === 0;
  const previousStart =
    dateRange === "custom" && midnight(start) && midnight(new Date(end.getTime() + 1))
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
  if (days === 0) return "Part of a day";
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
 * To the cent, half a cent away from zero. It is rounded as a decimal: $1.005
 * times 100 is 100.49999999999999 in binary. Adding amounts leaves a residue,
 * and a credit of nothing is $0.
 */
export const cents = (amount: number) =>
  (Math.sign(amount) * Math.round(Number(`${Math.abs(amount).toFixed(8)}e2`))) / 100 + 0;

/**
 * An amount in few characters: "$12.4K", or its dollars when it is less than a
 * thousand, so that $25 isn't shown as $0.0K.
 */
export function shortMoney(amount: number): string {
  const size = Math.abs(cents(amount));
  return size >= 1000 ? `${cents(amount) < 0 ? "-" : ""}$${(size / 1000).toFixed(1)}K` : fullMoney(amount);
}

/** An amount in full: "$1,234", or "$30.50" when it has cents. The same everywhere it is shown. */
export function fullMoney(amount: number): string {
  const exact = cents(amount);
  const size = Math.abs(exact).toLocaleString("en-AU", {
    minimumFractionDigits: Number.isInteger(exact) ? 0 : 2,
  });
  return `${exact < 0 ? "-" : ""}$${size}`;
}

/** Hours to one decimal: "1.2", and never "0.0" for work that took some time. */
export function shownHours(hours: number): string {
  const tenths = Math.round(hours * 10) / 10;
  return tenths === 0 && hours > 0 ? "<0.1" : tenths.toFixed(1);
}

/**
 * What a report is worth, to the cent: its latest estimate, or the cost recorded
 * on it when the estimate has no total. An estimate revised to $0 is worth $0.
 */
export function reportRevenue(report: {
  estimates?: Array<{ totalIncGST: number | null }> | null;
  totalCost?: number | null;
}): number {
  return cents(report.estimates?.[0]?.totalIncGST ?? report.totalCost ?? 0);
}

/** What a set of reports is worth together, to the cent. */
export function totalRevenue(reports: Array<Parameters<typeof reportRevenue>[0]>): number {
  return cents(reports.reduce((sum, report) => sum + reportRevenue(report), 0));
}

/**
 * Whether a date is when the work was due, not when it was finished. One still
 * to come is. So is one that was still to come when someone last worked on the
 * report: neither its day going by nor a background save finishes anything. A
 * date stamped by a save is a moment before it.
 */
export function isDueDate(date: Date, savedAt: Date): boolean {
  return date > new Date() || date.getTime() > savedAt.getTime() + 60_000;
}

/**
 * When a report was finished, or null while it isn't. An edit to a draft
 * finishes nothing, nor does the date it was due going by. A finished report
 * saved before finishing was dated falls back to when someone last worked on
 * it, else to when it was made: never to `updatedAt`, which every export and
 * background save moves.
 */
export function reportCompletedAt(report: {
  status: string;
  completionDate: Date | null;
  lastEditedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}): Date | null {
  if (report.status === "DRAFT" || report.status === "PENDING") return null;
  const { completionDate, lastEditedAt, updatedAt } = report;
  if (completionDate && !isDueDate(completionDate, lastEditedAt ?? updatedAt)) return completionDate;
  return report.status === "COMPLETED" || report.status === "APPROVED"
    ? (report.lastEditedAt ?? report.createdAt)
    : null;
}

/**
 * The completion date to show a reader. The day the work was due isn't one,
 * before it comes or after, and work that was reopened isn't finished.
 */
export function shownCompletionDate<T extends Date | string>(report: {
  status: string;
  completionDate?: T | null;
  lastEditedAt?: Date | string | null;
  updatedAt: Date | string;
}): T | null {
  const { status, completionDate, lastEditedAt, updatedAt } = report;
  if (status === "DRAFT" || status === "PENDING" || !completionDate) return null;
  return isDueDate(new Date(completionDate), new Date(lastEditedAt ?? updatedAt)) ? null : completionDate;
}

/**
 * The one event a report shows in recent activity, and when it happened: its
 * completion, else its last change, else its creation. An edit someone made is
 * a change however soon it came. Any other save within a minute is part of
 * making the report. The period has no say in it, so a report reads the same
 * whichever one is asked for.
 */
export function reportEvent(
  report: Parameters<typeof reportCompletedAt>[0],
): { type: "completed" | "updated" | "created"; at: Date } {
  const completed = reportCompletedAt(report);
  if (completed) return { type: "completed", at: completed };
  if (report.lastEditedAt && report.lastEditedAt > report.createdAt) {
    return { type: "updated", at: report.lastEditedAt };
  }
  return report.updatedAt.getTime() - report.createdAt.getTime() > 60_000
    ? { type: "updated", at: report.updatedAt }
    : { type: "created", at: report.createdAt };
}

/**
 * Percentage change, up or down in the direction the figure moved. A period of
 * credits is below zero, so the change is measured against its size. From
 * nothing there is no percentage: 100 either way stands for it. What is left
 * over from adding decimals is nothing.
 */
export function changePercent(now: number, before: number): number {
  const [current, previous] = [now, before].map((n) => Math.round(n * 1e6) / 1e6);
  if (previous === 0) return Math.sign(current) * 100;
  return ((current - previous) / Math.abs(previous)) * 100;
}

/**
 * The change as every card gives it: to one decimal, or null when there was
 * nothing before to measure it against.
 */
export function shownPercent(now: number, before: number): number | null {
  if (cents(before) === 0 && cents(now) !== 0) return null;
  return Math.round(changePercent(now, before) * 10) / 10 + 0;
}

/** The change in words: "+12.3%", "New" from nothing, and never "0%" for something that moved. */
export function changeText(now: number, before: number): string {
  const shown = shownPercent(now, before);
  if (shown === null) return now > 0 ? "New" : "Below zero";
  const moved = changePercent(now, before);
  const size = shown === 0 && moved !== 0 ? "<0.1" : Math.abs(shown).toLocaleString("en-AU");
  return `${moved > 0 ? "+" : moved < 0 ? "-" : ""}${size}%`;
}

interface ClientOnReport {
  clientId: string | null;
  clientName: string | null;
  client: { name: string | null; company?: string | null } | null;
}

/**
 * Names each report's client so that no two clients share a name, and figures
 * can be grouped by it. The company tells two clients of one name apart, or else
 * the client's id. A name typed on a report without choosing a client isn't
 * assumed to be either. Give it every report being compared, so that a client
 * has one name throughout.
 */
export function clientNamer(reports: ClientOnReport[]): (report: ClientOnReport) => string {
  const nameOf = (r: ClientOnReport) => r.client?.name || r.clientName || "Unknown";
  const keyOf = (r: ClientOnReport) => (r.clientId ? `client ${r.clientId}` : `typed ${nameOf(r)}`);
  const clients = new Map<string, { name: string; company: string | null; id: string | null }>();
  for (const r of reports) {
    clients.set(keyOf(r), {
      name: nameOf(r),
      company: r.client?.company?.trim() || null,
      id: r.clientId,
    });
  }
  const everyone = [...clients.entries()].sort(([a], [b]) => (a < b ? -1 : 1));
  const sameName = new Map<string, number>();
  const sameCompany = new Map<string, number>();
  const withCompany = (c: { name: string; company: string | null }) => `${c.name} (${c.company})`;
  for (const [, c] of everyone) {
    sameName.set(c.name, (sameName.get(c.name) ?? 0) + 1);
    if (c.company) sameCompany.set(withCompany(c), (sameCompany.get(withCompany(c)) ?? 0) + 1);
  }
  // A plain name belongs to whoever has it alone. Nobody else is given one, so
  // a client really called "Pat (East)" isn't joined by a Pat of East.
  const labels = new Map<string, string>();
  const taken = new Set(sameName.keys());
  for (const [key, c] of everyone) {
    if (sameName.get(c.name) === 1) {
      labels.set(key, c.name);
      continue;
    }
    const choices = c.id
      ? [
          ...(c.company && sameCompany.get(withCompany(c)) === 1 ? [withCompany(c)] : []),
          `${c.name} (client ${c.id.slice(-6)})`,
          `${c.name} (client ${c.id})`,
        ]
      : [`${c.name} (no client chosen)`];
    let label = choices.find((choice) => !taken.has(choice));
    for (let n = 2; !label; n++) {
      const numbered = `${choices.at(-1)} ${n}`;
      if (!taken.has(numbered)) label = numbered;
    }
    taken.add(label);
    labels.set(key, label);
  }
  return (r) => labels.get(keyOf(r)) ?? nameOf(r);
}

/**
 * The most common of some counted things. When several are level they are all
 * named, so that two cards never name different ones.
 */
export function leaders(counts: Array<{ name: string; value: number }>): { names: string[]; count: number } {
  const count = Math.max(0, ...counts.map((c) => c.value));
  const names = counts.filter((c) => count > 0 && c.value === count).map((c) => c.name).sort();
  return { names, count };
}

/** "Fire", "Fire and Water", "Fire, Mould and Water". */
export const listed = (names: string[]) =>
  names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/** Hours from creation to completion, or null if unfinished or dated before it began. */
export function turnaroundHours(
  report: Parameters<typeof reportCompletedAt>[0],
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
