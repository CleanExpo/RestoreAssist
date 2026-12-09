import { prisma } from "@/lib/prisma";
import { requirePlatformSupportPage } from "@/lib/admin-auth";
import {
  REFERRER_BUCKETS,
  weeklyFunnelTable,
} from "@/lib/analytics/signup-funnel";

export const dynamic = "force-dynamic";

const ROW_CAP = 5000;
const WEEKS = 8;

export default async function SignupFunnelPage() {
  await requirePlatformSupportPage();
  const since = new Date(Date.now() - WEEKS * 7 * 24 * 60 * 60 * 1000);
  const rows = await prisma.publicFunnelEvent.findMany({
    where: {
      createdAt: { gte: since },
      eventName: { in: ["signup_viewed", "signup_succeeded"] },
    },
    select: { eventName: true, referrerHost: true, createdAt: true },
    orderBy: { createdAt: "desc" },
    take: ROW_CAP,
  });
  const weeks = weeklyFunnelTable(rows, new Date(), WEEKS);

  return (
    <main className="mx-auto max-w-6xl px-4 py-10">
      <h1 className="text-2xl font-semibold text-brand-navy">Sign-up trials by source</h1>
      <p className="mt-2 max-w-2xl text-sm leading-relaxed text-slate-600">
        Each cell is trials started this week, with sign-up page views in brackets.
        The host is the referrer captured at the trial link. Direct means no external referrer.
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
      {rows.length >= ROW_CAP ? (
        <p className="mt-4 text-sm text-slate-600">
          Showing the latest {ROW_CAP} events in this window.
        </p>
      ) : null}
    </main>
  );
}
