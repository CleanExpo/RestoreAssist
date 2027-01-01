/**
 * Public sign-up funnel. Hosts are reduced to a fixed set before anything
 * is stored, so a private network name never lands in the admin table.
 * No new cookie: ref and UTM ride the existing first-touch cookie.
 */

import type { FirstTouch } from "@/lib/analytics/attribution";

export const FUNNEL_EVENTS = [
  "signup_viewed",
  "signup_submitted",
  "signup_succeeded",
  "first_report_created",
] as const;

export type FunnelEventName = (typeof FUNNEL_EVENTS)[number];

/** Columns of the weekly admin table, in display order. */
export const REFERRER_BUCKETS = [
  "chatgpt.com",
  "perplexity.ai",
  "grok.com",
  "gemini.google.com",
  "claude.ai",
  "copilot.microsoft.com",
  "google",
  "google-ads",
  "direct",
  "other",
] as const;

export type ReferrerBucket = (typeof REFERRER_BUCKETS)[number];

export const TERMS_MUST_BE_TICKED =
  "Tick to accept the Terms of Service and Privacy Policy.";

const HOST_ALIASES: Record<string, ReferrerBucket> = {
  "chatgpt.com": "chatgpt.com",
  "chat.openai.com": "chatgpt.com",
  "perplexity.ai": "perplexity.ai",
  "grok.com": "grok.com",
  "grok.x.ai": "grok.com",
  "gemini.google.com": "gemini.google.com",
  "claude.ai": "claude.ai",
  "copilot.microsoft.com": "copilot.microsoft.com",
};

const OWN_HOST = "restoreassist.app";

/** utm_source values that name a column without being a hostname. */
const SOURCE_NAMES: Record<string, ReferrerBucket> = {
  chatgpt: "chatgpt.com",
  openai: "chatgpt.com",
  perplexity: "perplexity.ai",
  grok: "grok.com",
  gemini: "gemini.google.com",
  claude: "claude.ai",
  copilot: "copilot.microsoft.com",
  google: "google",
  "google-ads": "google-ads",
};

/**
 * Map a utm_source onto the admin columns. A tag the table has no column for
 * is "other", never "direct": the visit was tagged, so it did not come direct.
 */
export function bucketSource(source: string): ReferrerBucket {
  const clean = source.trim().toLowerCase();
  const named = SOURCE_NAMES[clean];
  if (named) return named;
  const asHost = bucketReferrerHost(clean);
  return asHost === "direct" ? "other" : asHost;
}

function bareHost(host: string): string {
  return host.toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
}

/** Map a referrer hostname onto the admin columns. Missing means direct. */
export function bucketReferrerHost(host: string | null | undefined): ReferrerBucket {
  if (!host) return "direct";
  const bare = bareHost(host);
  if (!bare) return "direct";
  // Our own pages are internal navigation, not an acquisition source.
  if (bare === OWN_HOST || bare.endsWith(`.${OWN_HOST}`)) return "direct";
  const alias = HOST_ALIASES[bare];
  if (alias) return alias;
  if (bare.endsWith(".chatgpt.com")) return "chatgpt.com";
  if (bare.endsWith(".perplexity.ai")) return "perplexity.ai";
  if (bare.endsWith(".grok.com")) return "grok.com";
  if (bare.endsWith(".claude.ai")) return "claude.ai";
  if (
    bare === "google.com" ||
    bare === "google.com.au" ||
    bare === "google.co.nz" ||
    bare.endsWith(".google.com") ||
    bare.endsWith(".google.com.au") ||
    bare.endsWith(".google.co.nz")
  ) {
    return "google";
  }
  return "other";
}

export function funnelAttributionFields(touch: FirstTouch | null): {
  referrerHost: ReferrerBucket;
  ref: string | null;
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  utmContent: string | null;
  utmTerm: string | null;
} {
  return {
    // The tag wins over the referrer: an assistant link or an ad click often
    // arrives with no referrer at all, and would otherwise look direct.
    referrerHost: touch?.source
      ? bucketSource(touch.source)
      : bucketReferrerHost(touch?.referrer),
    ref: touch?.ref ?? null,
    utmSource: touch?.source ?? null,
    utmMedium: touch?.medium ?? null,
    utmCampaign: touch?.campaign ?? null,
    utmContent: touch?.content ?? null,
    utmTerm: touch?.term ?? null,
  };
}

export type FunnelRow = {
  eventName: string;
  referrerHost: string;
  createdAt: Date;
};

export type WeeklyFunnelCell = Record<ReferrerBucket, number>;

export type WeeklyFunnelWeek = {
  weekStart: string;
  viewed: WeeklyFunnelCell;
  started: WeeklyFunnelCell;
};

function emptyCell(): WeeklyFunnelCell {
  return {
    "chatgpt.com": 0,
    "perplexity.ai": 0,
    "grok.com": 0,
    "gemini.google.com": 0,
    "claude.ai": 0,
    "copilot.microsoft.com": 0,
    google: 0,
    "google-ads": 0,
    direct: 0,
    other: 0,
  };
}

/** Monday of the UTC week, as YYYY-MM-DD. */
export function utcWeekStart(date: Date): string {
  const day = new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()),
  );
  const weekday = day.getUTCDay();
  const mondayOffset = weekday === 0 ? 6 : weekday - 1;
  day.setUTCDate(day.getUTCDate() - mondayOffset);
  return day.toISOString().slice(0, 10);
}

function asBucket(host: string): ReferrerBucket {
  return (REFERRER_BUCKETS as readonly string[]).includes(host)
    ? (host as ReferrerBucket)
    : "other";
}

/** One database count: events of one name, from one source, in one UTC week. */
export type FunnelCount = {
  weekStart: string;
  eventName: string;
  referrerHost: string;
  count: number;
};

/**
 * Last `weeks` UTC weeks, newest first, from per-week counts. `viewed` is
 * signup_viewed. `started` is signup_succeeded: a trial that was created.
 */
export function weeklyFunnelTableFromCounts(
  counts: readonly FunnelCount[],
  now: Date,
  weeks = 8,
): WeeklyFunnelWeek[] {
  const start = utcWeekStart(now);
  const keys: string[] = [];
  const cursor = new Date(`${start}T00:00:00.000Z`);
  for (let i = 0; i < weeks; i += 1) {
    keys.push(utcWeekStart(cursor));
    cursor.setUTCDate(cursor.getUTCDate() - 7);
  }
  const byWeek = new Map<string, WeeklyFunnelWeek>();
  for (const key of keys) {
    byWeek.set(key, { weekStart: key, viewed: emptyCell(), started: emptyCell() });
  }
  for (const c of counts) {
    const week = byWeek.get(c.weekStart);
    if (!week) continue;
    const bucket = asBucket(c.referrerHost);
    const n = Number(c.count) || 0;
    if (c.eventName === "signup_viewed") week.viewed[bucket] += n;
    if (c.eventName === "signup_succeeded") week.started[bucket] += n;
  }
  return keys.map((key) => byWeek.get(key)!);
}

/** The same table from individual rows (one count each). */
export function weeklyFunnelTable(
  rows: readonly FunnelRow[],
  now: Date,
  weeks = 8,
): WeeklyFunnelWeek[] {
  return weeklyFunnelTableFromCounts(
    rows.map((row) => ({
      weekStart: utcWeekStart(row.createdAt),
      eventName: row.eventName,
      referrerHost: row.referrerHost,
      count: 1,
    })),
    now,
    weeks,
  );
}
