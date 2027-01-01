"use client";

/**
 * Gap 3 (17/12/2026) — on a draft invoice, offer the job's unbilled
 * consumables and receipts as draft lines. The user ticks what to add;
 * nothing is billed without that choice.
 */
import { useCallback, useEffect, useState } from "react";
import toast from "react-hot-toast";
import { formatMoney } from "@/lib/locale/format";
import { apiErrorMessage } from "@/lib/api-error-message";

interface Line {
  sourceKind: "consumable" | "receipt";
  sourceId: string;
  description: string;
  quantity: number;
  total: number;
}

export function InvoiceJobItemsPanel({
  invoiceId,
  inspectionId,
  currency,
  onAdded,
}: {
  invoiceId: string;
  inspectionId: string;
  /** The invoice's own currency decides the format (AUD or NZD). */
  currency: string;
  onAdded?: () => void;
}) {
  const [lines, setLines] = useState<Line[]>([]);
  const [unpriced, setUnpriced] = useState<{ id: string; name: string }[]>([]);
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);

  const key = (l: Line) => `${l.sourceKind}:${l.sourceId}`;

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/inspections/${inspectionId}/job-items`);
      if (!res.ok) return;
      const { data } = await res.json();
      setLines(data.suggestions?.lines ?? []);
      setUnpriced(data.suggestions?.unpriced ?? []);
      setChosen(new Set());
    } catch {
      // The invoice page stays usable.
    }
  }, [inspectionId]);

  useEffect(() => {
    load();
  }, [load]);

  if (lines.length === 0 && unpriced.length === 0) return null;

  // A receipt's odd-cent line rides with its main line, so show one row per source.
  const rows = [...new Map(lines.map((l) => [key(l), l])).values()].map((l) => ({
    ...l,
    total: lines.filter((x) => key(x) === key(l)).reduce((s, x) => s + x.total, 0),
  }));

  const add = async () => {
    setBusy(true);
    try {
      const picked = rows.filter((r) => chosen.has(key(r)));
      const res = await fetch(`/api/invoices/${invoiceId}/job-items`, {
        method: "POST",
        headers: { "content-type": "application/json", "Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify({
          inspectionId,
          usageIds: picked.filter((r) => r.sourceKind === "consumable").map((r) => r.sourceId),
          receiptIds: picked.filter((r) => r.sourceKind === "receipt").map((r) => r.sourceId),
        }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        toast.error(apiErrorMessage(data) ?? "Could not add the items");
        return;
      }
      toast.success("Added to the invoice");
      await load();
      onAdded?.();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="bg-white dark:bg-slate-800 rounded-lg border border-slate-200 dark:border-slate-700 p-6">
      <h2 className="text-lg font-semibold text-slate-900 dark:text-white mb-1">
        Consumables and receipts from the job
      </h2>
      <p className="text-sm text-slate-600 dark:text-slate-300 mb-3">
        Tick what to add to this invoice. Receipts are charged at cost.
      </p>
      <ul className="space-y-1 text-sm">
        {rows.map((r) => (
          <li key={key(r)} className="flex items-center gap-2">
            <input
              type="checkbox"
              aria-label={`Add ${r.description}`}
              checked={chosen.has(key(r))}
              onChange={(e) => {
                const next = new Set(chosen);
                if (e.target.checked) next.add(key(r));
                else next.delete(key(r));
                setChosen(next);
              }}
            />
            <span className="flex-1 text-slate-700 dark:text-slate-200">
              {r.sourceKind === "consumable" ? `${r.quantity} × ${r.description}` : r.description}
            </span>
            <span className="text-slate-900 dark:text-white">{formatMoney(r.total, currency === "NZD" ? "NZ" : "AU")}</span>
          </li>
        ))}
      </ul>
      {unpriced.length > 0 && (
        <p className="mt-3 text-sm text-amber-700 dark:text-amber-400">
          No rate yet for {unpriced.map((u) => u.name).join(", ")}. Add them to your
          consumables list in pricing settings to bill them.
        </p>
      )}
      <button
        type="button"
        onClick={add}
        disabled={busy || chosen.size === 0}
        className="mt-3 px-3 py-1.5 rounded bg-brand-harbour-500 text-white text-sm disabled:opacity-50"
      >
        Add to invoice
      </button>
    </div>
  );
}
