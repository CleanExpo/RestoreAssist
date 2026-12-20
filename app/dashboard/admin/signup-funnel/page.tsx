import { prisma } from "@/lib/prisma";
import { requirePlatformSupportPage } from "@/lib/admin-auth";
import {
  REFERRER_BUCKETS,
  type FunnelCount,
  utcWeekStart,
  weeklyFunnelTableFromCounts,
} from "@/lib/analytics/signup-funnel";

export const dynamic = "force-dynamic";

const WEEKS = 8;

export default async function SignupFunnelPage() {
  await requirePlatformSupportPage();
  const now = new Date();
  // From the Monday of the oldest week shown, so that week is complete.
  const since = new Date(`${utcWeekStart(now)}T00:00:00.000Z`);
  since.setUTCDate(since.getUTCDate() - (WEEKS - 1) * 7);
  // Counted in the database, grouped by UTC week (Monday start, as
  // utcWeekStart), source and event: no row cap, so views can never crowd
  // trials out. createdAt is stored as UTC without a zone.
  const counts = await prisma.$queryRaw<FunnelCount[]>`
    SELECT to_char(date_trunc('week', "createdAt"), 'YYYY-MM-DD') AS "weekStart",
           "eventName",
           "referrerHost",
           COUNT(*)::int AS "count"
      FROM "PublicFunnelEvent"
     WHERE "createdAt" >= ${since}
       AND "eventName" IN ('signup_viewed', 'signup_succeeded')
     GROUP BY 1, 2, 3`;
  const weeks = weeklyFunnelTableFromCounts(counts, now, WEEKS);

  return (
    <main className="mx-auto max-w-6xl px-4 py-10">
      <h1 className="text-2xl font-semibold text-brand-navy">Sign-up trials by source</h1>
      <p className="mt-2 max-w-2xl text-sm leading-relaxed text-slate-600">
        Each cell is trials started this week, with sign-up page views in brackets.
        The column is the visit's utm_source tag when it has one (Google Ads clicks have their own
        column), otherwise the referring host. Direct means no tag and no outside referrer.
      </p>
      <div className="mt-6 overflow-x-auto">
        <table className="w-full border-collapse text-left text-sm">
          <caption className="sr-only">
            Weekly trials started and sign-up views by referrer host
          </caption>
          <thead>
            <tr>
              <th className="border-b border-slate-200 px-3 py-2 font-medium">Week starting</th>
              {REFERRER_BUCKETS.map((host) => (
                <th key={host} className="border-b border-slate-200 px-3 py-2 font-medium">
                  {host}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {weeks.map((week) => (
              <tr key={week.weekStart}>
                <th className="border-b border-slate-100 px-3 py-2 font-medium text-brand-navy">
                  {week.weekStart}
                </th>
                {REFERRER_BUCKETS.map((host) => (
                  <td key={host} className="border-b border-slate-100 px-3 py-2 tabular-nums">
                    {week.started[host]}{" "}
                    <span className="text-slate-500">({week.viewed[host]})</span>
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </main>
  );
}
