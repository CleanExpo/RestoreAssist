"use client";

/**
 * "Amount owing" on the homeowner portal (founder, 17/12/2026). Lists the
 * job's outstanding invoices and links each to its own invoice page, where
 * the homeowner can pay the restorer directly. Renders nothing when nothing
 * is owing, so it is safe on every portal.
 */

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";

interface PortalInvoiceItem {
  invoiceNumber: string;
  amountDue: number;
  currency: string;
  payPath: string;
}

function money(cents: number, currency: string): string {
  return new Intl.NumberFormat("en-AU", { style: "currency", currency }).format(cents / 100);
}

export function PortalPaySection({ token }: { token: string }) {
  const [items, setItems] = useState<PortalInvoiceItem[]>([]);

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/portal/${encodeURIComponent(token)}/invoices`, { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : { invoices: [] }))
      .then((data: { invoices?: PortalInvoiceItem[] }) => {
        if (!cancelled) setItems(Array.isArray(data.invoices) ? data.invoices : []);
      })
      .catch(() => {
        if (!cancelled) setItems([]);
      });
    return () => {
      cancelled = true;
    };
  }, [token]);

  if (items.length === 0) return null;

  return (
    <section aria-labelledby="portal-amount-owing" className="rounded-xl border border-slate-200 bg-white p-5">
      <h2 id="portal-amount-owing" className="text-base font-semibold text-slate-900">
        Amount owing
      </h2>
      <ul className="mt-3 space-y-3">
        {items.map((item) => (
          <li key={item.invoiceNumber} className="flex items-center justify-between gap-3">
            <span className="text-sm text-slate-700">
              Invoice {item.invoiceNumber}:{" "}
              <span className="font-semibold text-slate-900">{money(item.amountDue, item.currency)}</span>
            </span>
            <Button asChild size="sm">
              <a href={item.payPath}>View and pay</a>
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}
