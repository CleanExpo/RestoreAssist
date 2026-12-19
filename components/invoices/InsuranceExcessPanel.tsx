"use client";

/**
 * Insurance excess panel on the invoice page (gap 4, 17/12/2026).
 *
 * Shows the linked insurer/homeowner pair when the excess has been split off,
 * offers the split on a DRAFT invoice, and offers undo while both are drafts.
 * The server does the maths (lib/invoices/excess-split.ts).
 */
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import toast from "react-hot-toast";
import { formatMoney } from "@/lib/locale/format";
import { isDraft } from "@/lib/invoice-status";
import { apiErrorMessage } from "@/lib/api-error-message";

interface PairSide {
  id: string;
  invoiceNumber: string;
  status: string;
  customerName: string;
  totalIncGST: number;
  amountDue: number;
  currency: string;
}

interface Props {
  invoiceId: string;
  invoiceStatus: string;
  /** Prefill for the homeowner (the job's client), if the page has it. */
  defaultName?: string;
  defaultEmail?: string;
  onChanged?: () => void;
}

const money = (cents: number, currency: string) =>
  formatMoney(cents, currency === "NZD" ? "NZ" : "AU");

export function InsuranceExcessPanel({
  invoiceId,
  invoiceStatus,
  defaultName = "",
  defaultEmail = "",
  onChanged,
}: Props) {
  const [pair, setPair] = useState<{
    insurer: PairSide | null;
    excess: PairSide | null;
    available?: boolean;
  } | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [amount, setAmount] = useState("");
  const [name, setName] = useState(defaultName);
  const [email, setEmail] = useState(defaultEmail);

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/invoices/${invoiceId}/excess`);
      if (res.ok) {
        const json = await res.json();
        setPair(json.data);
      }
    } catch {
      // Panel is supplementary; the invoice page stays usable.
    }
  }, [invoiceId]);

  useEffect(() => {
    load();
  }, [load]);

  const split = async () => {
    setBusy(true);
    try {
      const res = await fetch(`/api/invoices/${invoiceId}/excess`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Idempotency-Key": crypto.randomUUID(),
        },
        body: JSON.stringify({
          excessAmount: Number(amount),
          homeowner: { name, email },
        }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        toast.error(apiErrorMessage(data) ?? "Could not split off the excess");
        return;
      }
      toast.success("Excess invoice created");
      setOpen(false);
      await load();
      onChanged?.();
    } finally {
      setBusy(false);
    }
  };

  const undo = async () => {
    setBusy(true);
    try {
      const res = await fetch(`/api/invoices/${invoiceId}/excess`, { method: "DELETE" });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        toast.error(apiErrorMessage(data) ?? "Could not undo the split");
        return;
      }
      toast.success("Excess split undone");
      await load();
      onChanged?.();
    } finally {
      setBusy(false);
    }
  };

  const hasSplit = !!pair?.excess && !!pair?.insurer;
  const bothDraft =
    hasSplit && isDraft(pair!.insurer!.status) && isDraft(pair!.excess!.status);

  // An option, not the default: offered only when this invoice's client is set
  // up as an insurer (the server decides; see excessSplitAvailableFor).
  if (!hasSplit && (!isDraft(invoiceStatus) || !pair?.available)) return null;

  return (
    <div className="bg-white dark:bg-slate-800 rounded-lg border border-slate-200 dark:border-slate-700 p-6">
      <h2 className="text-lg font-semibold text-slate-900 dark:text-white mb-3">
        Insurance excess
      </h2>

      {hasSplit ? (
        <div className="space-y-2 text-sm">
          {[
            { label: "Insurer", side: pair!.insurer! },
            { label: "Homeowner (excess)", side: pair!.excess! },
          ].map(({ label, side }) => (
            <div key={side.id} className="flex items-center justify-between gap-3">
              <span className="text-slate-600 dark:text-slate-300">{label}</span>
              <Link
                href={`/dashboard/invoices/${side.id}`}
                className="font-medium text-brand-harbour-500 hover:text-brand-harbour-600"
              >
                {side.invoiceNumber}
              </Link>
              <span className="text-slate-900 dark:text-white">
                {money(side.totalIncGST, side.currency)}
              </span>
            </div>
          ))}
          {bothDraft && (
            <button
              type="button"
              onClick={undo}
              disabled={busy}
              className="mt-2 text-sm text-slate-600 dark:text-slate-300 underline"
            >
              Undo the split
            </button>
          )}
        </div>
      ) : open ? (
        <div className="space-y-3 text-sm">
          <p className="text-slate-600 dark:text-slate-300">
            The homeowner gets their own invoice for the excess. This invoice drops by
            the same amount, so the insurer is billed the balance.
          </p>
          <label className="block">
            <span className="text-slate-700 dark:text-slate-200">Excess, including GST</span>
            <input
              type="number"
              min={0}
              step="0.01"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              className="mt-1 w-full px-2 py-1.5 border border-slate-300 dark:border-slate-600 rounded bg-white dark:bg-slate-700"
            />
          </label>
          <label className="block">
            <span className="text-slate-700 dark:text-slate-200">Homeowner name</span>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              className="mt-1 w-full px-2 py-1.5 border border-slate-300 dark:border-slate-600 rounded bg-white dark:bg-slate-700"
            />
          </label>
          <label className="block">
            <span className="text-slate-700 dark:text-slate-200">Homeowner email</span>
            <input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="mt-1 w-full px-2 py-1.5 border border-slate-300 dark:border-slate-600 rounded bg-white dark:bg-slate-700"
            />
          </label>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={split}
              disabled={busy || !amount || !name || !email}
              className="px-3 py-1.5 rounded bg-brand-harbour-500 text-white disabled:opacity-50"
            >
              Create excess invoice
            </button>
            <button type="button" onClick={() => setOpen(false)} className="px-3 py-1.5">
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="text-sm font-medium text-brand-harbour-500 hover:text-brand-harbour-600"
        >
          Bill the homeowner's excess separately
        </button>
      )}
    </div>
  );
}
