"use client";

/**
 * Who pays you, and how fast: by client type and by client. The restorer's
 * own view of their own debtors (homeowners, commercial clients and insurers
 * they bill under an agreement alike). Owners and managers only; the API
 * refuses everyone else.
 */
import { apiErrorMessage } from "@/lib/api-error-message";
import { useEffect, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Clock } from "lucide-react";
import { formatMoney } from "@/lib/locale/format";
import { useOrganizationGst } from "@/hooks/use-organization-gst";
import { CLIENT_TYPE_LABELS } from "@/lib/invoices/payment-terms";
import type {
  ClientPayRow,
  ClientTypePayRow,
} from "@/lib/invoices/days-to-pay-by-client";

const TYPE_LABEL: Record<string, string> = {
  ...CLIENT_TYPE_LABELS,
  UNSET: "Type not set",
};
const TOP_CLIENTS = 10;

function days(n: number | null) {
  return n === null ? "—" : `${n} days`;
}

export function DaysToPayByClient() {
  const { treatment } = useOrganizationGst();
  const [data, setData] = useState<{
    clients: ClientPayRow[];
    clientTypes: ClientTypePayRow[];
    truncated: boolean;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    fetch("/api/invoices/payments/by-client")
      .then(async (r) => {
        const body = await r.json().catch(() => null);
        if (!r.ok) throw new Error(apiErrorMessage(body) ?? "Could not load");
        return body;
      })
      .then((body) => live && setData(body))
      .catch((e: Error) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, []);

  const money = (cents: number) => formatMoney(cents, treatment.country);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base flex items-center gap-2">
          <Clock className="h-4 w-4" aria-hidden="true" />
          Who pays you, and how fast
        </CardTitle>
        <p className="text-sm text-muted-foreground">
          Paid invoices from the last 12 months, and everything still owed.
          Days to pay counts from when the invoice was sent.
        </p>
      </CardHeader>
      <CardContent className="space-y-6">
        {error && <p className="text-sm text-red-600">{error}</p>}
        {!data && !error && <Skeleton className="h-24 w-full" />}
        {data && data.clientTypes.length === 0 && (
          <p className="text-sm text-muted-foreground">No sent or paid invoices yet.</p>
        )}
        {data && data.clientTypes.length > 0 && (
          <>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <caption className="sr-only">Days to pay by client type</caption>
                <thead>
                  <tr className="text-left text-muted-foreground">
                    <th scope="col" className="py-1 pr-3">Client type</th>
                    <th scope="col" className="py-1 pr-3">Clients</th>
                    <th scope="col" className="py-1 pr-3">Average</th>
                    <th scope="col" className="py-1 pr-3">Median</th>
                    <th scope="col" className="py-1 pr-3">Owed</th>
                    <th scope="col" className="py-1">Overdue</th>
                  </tr>
                </thead>
                <tbody>
                  {data.clientTypes.map((t) => (
                    <tr key={t.clientType} className="border-t">
                      <td className="py-1 pr-3">{TYPE_LABEL[t.clientType]}</td>
                      <td className="py-1 pr-3">{t.clients}</td>
                      <td className="py-1 pr-3">{days(t.averageDaysToPay)}</td>
                      <td className="py-1 pr-3">{days(t.medianDaysToPay)}</td>
                      <td className="py-1 pr-3">{money(t.outstandingCents)}</td>
                      <td className="py-1">{money(t.overdueCents)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <caption className="text-left text-sm font-medium pb-2">
                  Clients owing the most
                </caption>
                <thead>
                  <tr className="text-left text-muted-foreground">
                    <th scope="col" className="py-1 pr-3">Client</th>
                    <th scope="col" className="py-1 pr-3">Average</th>
                    <th scope="col" className="py-1 pr-3">Owed</th>
                    <th scope="col" className="py-1 pr-3">Overdue</th>
                    <th scope="col" className="py-1">Oldest overdue</th>
                  </tr>
                </thead>
                <tbody>
                  {data.clients.slice(0, TOP_CLIENTS).map((c) => (
                    <tr key={c.clientId ?? c.client} className="border-t">
                      <td className="py-1 pr-3">
                        {c.client}
                        <span className="block text-xs text-muted-foreground">
                          {TYPE_LABEL[c.clientType]}
                        </span>
                      </td>
                      <td className="py-1 pr-3">{days(c.averageDaysToPay)}</td>
                      <td className="py-1 pr-3">{money(c.outstandingCents)}</td>
                      <td className="py-1 pr-3">{money(c.overdueCents)}</td>
                      <td className="py-1">{days(c.oldestOverdueDays)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {data.truncated && (
              <p className="text-xs text-muted-foreground">
                Showing your most recent 2,000 invoices in each group.
              </p>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
