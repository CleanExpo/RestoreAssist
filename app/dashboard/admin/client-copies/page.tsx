import Link from "next/link";

import { requirePlatformSupportPage } from "@/lib/admin-auth";
import { prisma } from "@/lib/prisma";

export const dynamic = "force-dynamic";
export const metadata = { title: "Client copies | RestoreAssist" };

const MAX_ROWS = 500;

/**
 * Read-only list of the client copies that have reported (app/api/self-host/beacon).
 * Gated here as well as in the segment layout: layouts and pages render in parallel.
 */
export default async function ClientCopiesPage() {
  await requirePlatformSupportPage();
  const copies = await prisma.selfHostedCopy.findMany({
    select: { licenceId: true, version: true, healthy: true, lastSeenAt: true },
    orderBy: { lastSeenAt: "desc" },
    take: MAX_ROWS,
  });

  return (
    <div className="max-w-9xl mx-auto space-y-6 px-4 py-8 sm:px-6">
      <header>
        <Link
          href="/dashboard/admin"
          className="text-sm text-muted-foreground underline"
        >
          Back to Admin
        </Link>
        <h1 className="mt-3 text-2xl font-semibold">Client copies</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Each client&apos;s own server reports its version and health when it
          starts and once a day. A copy that has not reported for more than a
          day may be switched off or unable to reach us.
        </p>
      </header>

      {copies.length === 0 ? (
        <p className="rounded-lg border bg-card p-4 text-sm">
          No client copy has reported yet.
        </p>
      ) : (
        <div className="overflow-x-auto rounded-lg border bg-card">
          <table className="w-full text-left text-sm">
            <thead className="border-b text-muted-foreground">
              <tr>
                <th scope="col" className="p-3 font-medium">
                  Licence
                </th>
                <th scope="col" className="p-3 font-medium">
                  Version
                </th>
                <th scope="col" className="p-3 font-medium">
                  Health at last report
                </th>
                <th scope="col" className="p-3 font-medium">
                  Last report (Brisbane time)
                </th>
              </tr>
            </thead>
            <tbody>
              {copies.map((copy) => (
                <tr key={copy.licenceId} className="border-b last:border-0">
                  <td className="p-3 font-mono">{copy.licenceId}</td>
                  <td className="p-3 font-mono">{copy.version}</td>
                  <td className="p-3">
                    {copy.healthy ? "OK" : "Needs attention"}
                  </td>
                  <td className="whitespace-nowrap p-3">
                    {copy.lastSeenAt.toLocaleString("en-AU", {
                      timeZone: "Australia/Brisbane",
                      dateStyle: "medium",
                      timeStyle: "short",
                    })}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {copies.length === MAX_ROWS && (
        <p className="text-sm text-muted-foreground">
          Showing the {MAX_ROWS} most recent only.
        </p>
      )}
    </div>
  );
}
