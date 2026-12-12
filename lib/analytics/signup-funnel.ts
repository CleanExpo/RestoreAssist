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

function bareHost(host: string): string {
  return host.toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
}

/** Map a referrer hostname onto the admin columns. Missing means direct. */
export function bucketReferrerHost(host: string | null | undefined): ReferrerBucket {
  if (!host) return "direct";
  const bare = bareHost(host);
  if (!bare) return "direct";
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
    referrerHost: bucketReferrerHost(touch?.referrer),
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

/**
 * Last `weeks` UTC weeks, newest first. `viewed` is signup_viewed.
 * `started` is signup_succeeded: a trial that was actually created.
 */
export function weeklyFunnelTable(
  rows: readonly FunnelRow[],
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
  for (const row of rows) {
    const week = byWeek.get(utcWeekStart(row.createdAt));
    if (!week) continue;
    const bucket = asBucket(row.referrerHost);
    if (row.eventName === "signup_viewed") week.viewed[bucket] += 1;
    if (row.eventName === "signup_succeeded") week.started[bucket] += 1;
  }
  return keys.map((key) => byWeek.get(key)!);
}
