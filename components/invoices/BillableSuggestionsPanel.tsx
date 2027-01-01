"use client";

/**
 * Gap sweep 17/12/2026, item 1 — suggested labour and hire lines for a draft
 * invoice, from the linked job's site visits and hire units, at the
 * business's own rates. Nothing is added until the user chooses "Add"; a line
 * whose rate is not set on the price list cannot be added at $0.
 */
import { useEffect, useState } from "react";
import Link from "next/link";
import { formatMoney } from "@/lib/locale/format";
import type { Country } from "@/lib/gst-rules";

export interface SuggestedLineView {
  key: string;
  category: "Labour" | "Equipment";
  description: string;
  quantity: number;
  unit: "hours" | "days";
  unitPriceCents: number | null;
  gstRatePercent: number;
  subtotalCents: number | null;
}

interface SuggestionsBody {
  lines: SuggestedLineView[];
  skipped: { reason: string; detail: string }[];
  unitsStillOnSite: number;
  jobLinked: boolean;
}

export function BillableSuggestionsPanel({
  invoiceId,
  country,
  addedKeys,
  onAdd,
}: {
  invoiceId: string;
  country: Country;
  addedKeys: ReadonlySet<string>;
  onAdd: (line: SuggestedLineView) => void;
}) {
  const [data, setData] = useState<SuggestionsBody | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    fetch(`/api/invoices/${invoiceId}/billable-suggestions`, { cache: "no-store" })
      .then(async (res) => {
        if (!live) return;
        if (!res.ok) {
          setError("Suggested labour and hire lines could not be loaded.");
          return;
        }
        setData(((await res.json()) as { data: SuggestionsBody }).data);
      })
      .catch(() => live && setError("Suggested labour and hire lines could not be loaded."));
    return () => {
      live = false;
    };
  }, [invoiceId]);

  if (error) {
    return <p className="text-sm text-slate-600 dark:text-slate-300">{error}</p>;
  }
  if (!data || !data.jobLinked || (data.lines.length === 0 && data.skipped.length === 0)) return null;

  return (
    <section
      aria-labelledby="billable-suggestions-heading"
      className="bg-white dark:bg-slate-800 rounded-lg border border-slate-200 dark:border-slate-700 p-6"
    >
      <h2 id="billable-suggestions-heading" className="text-lg font-semibold text-slate-900 dark:text-white">
        Suggested billable items
      </h2>
      <p className="text-sm text-slate-600 dark:text-slate-300 mb-4">
        From this job&apos;s site visits and hire units, at your price list rates. Check each line before adding it.
        {data.unitsStillOnSite > 0 &&
          ` ${data.unitsStillOnSite} unit${data.unitsStillOnSite === 1 ? " is" : "s are"} still on site, counted to today.`}
      </p>
      <ul className="space-y-2">
        {data.lines.map((line) => {
          const added = addedKeys.has(line.key);
          return (
            <li
              key={line.key}
              className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-slate-50 dark:bg-slate-700/30 p-3 text-sm"
            >
              <div>
                <p className="font-medium text-slate-900 dark:text-white">{line.description}</p>
                <p className="text-slate-600 dark:text-slate-300">
                  {line.quantity} {line.unit}
                  {line.unitPriceCents !== null && line.subtotalCents !== null
                    ? ` × ${formatMoney(line.unitPriceCents, country)} = ${formatMoney(line.subtotalCents, country)} ex GST`
                    : " · no rate set on your price list"}
                </p>
              </div>
              {line.unitPriceCents === null ? (
                <Link href="/dashboard/pricing-config" className="text-brand-harbour-600 underline">
                  Set the rate
                </Link>
              ) : (
                <button
                  type="button"
                  disabled={added}
                  onClick={() => onAdd(line)}
                  className="min-h-[36px] px-3 rounded-lg bg-brand-harbour-500 hover:bg-brand-harbour-600 text-white disabled:opacity-60"
                >
                  {added ? "Added" : "Add"}
                </button>
              )}
            </li>
          );
        })}
      </ul>
      {data.skipped.length > 0 && (
        <ul className="mt-3 text-xs text-slate-600 dark:text-slate-300 list-disc pl-5">
          {data.skipped.map((s) => (
            <li key={s.detail}>{s.detail}. Not suggested.</li>
          ))}
        </ul>
      )}
    </section>
  );
}
