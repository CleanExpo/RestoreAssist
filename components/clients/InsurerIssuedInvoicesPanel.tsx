"use client";

/**
 * Insurer-issued invoices (RCTI) for a client set up as an insurer. Optional:
 * the business uses it only when an insurer agreement has the insurer issue
 * the tax invoice. Founder ruling 17/12/2026.
 */
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { formatMoney, formatDate } from "@/lib/locale/format";
import { useOrganizationGst } from "@/hooks/use-organization-gst";
import { apiErrorMessage } from "@/lib/api-error-message";
import { readFigure } from "@/lib/onboarding-import/money";

interface Row {
  id: string;
  rctiNumber: string;
  issueDate: string;
  totalIncGST: number;
  overrideReason: string | null;
}

const EMPTY = { rctiNumber: "", issueDate: "", amount: "", gst: "", reportId: "", overrideReason: "" };

/** Dollars as typed, in whole cents; -1 (which the server refuses) when they aren't clear, or finer than a cent. */
function toCents(typed: string): number {
  const dollars = readFigure(typed.trim().replace(/^\$\s?/, ""));
  if (dollars === null) return -1;
  const cents = Math.round(dollars * 100);
  return Math.abs(cents - dollars * 100) < 1e-4 ? cents : -1;
}

export default function InsurerIssuedInvoicesPanel({ clientId }: { clientId: string }) {
  const { treatment } = useOrganizationGst();
  const [rows, setRows] = useState<Row[]>([]);
  const [total, setTotal] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState(EMPTY);
  const [needsReason, setNeedsReason] = useState(false);
  const url = `/api/clients/${clientId}/insurer-issued-invoices`;

  const load = useCallback(() => {
    fetch(url)
      .then(async (r) => {
        const b = await r.json().catch(() => null);
        if (!r.ok) throw new Error(apiErrorMessage(b) ?? "Could not load");
        setRows(b.data.invoices);
        setTotal(b.data.total);
      })
      .catch((e: Error) => setError(e.message));
  }, [url]);
  useEffect(load, [load]);

  const save = async () => {
    setError(null);
    if (!form.amount.trim()) {
      setError("Enter the amount before GST");
      return;
    }
    setSaving(true);
    try {
      const r = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          rctiNumber: form.rctiNumber,
          issueDate: form.issueDate,
          subtotalExGST: toCents(form.amount),
          gstAmount: form.gst.trim() ? toCents(form.gst) : null,
          reportId: form.reportId || null,
          overrideReason: form.overrideReason || null,
        }),
      });
      const b = await r.json().catch(() => null);
      if (!r.ok) {
        if (r.status === 409 && b?.error?.fields?.overrideReason) {
          setNeedsReason(true);
        }
        throw new Error(apiErrorMessage(b) ?? "Could not save");
      }
      setForm(EMPTY);
      setNeedsReason(false);
      load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <section aria-labelledby="rcti-heading" className="rounded-lg border border-slate-200 dark:border-slate-700 p-4 space-y-3">
      <h2 id="rcti-heading" className="font-medium">Invoices this insurer issued to you</h2>
      <p className="text-sm text-slate-600 dark:text-slate-400">
        If your agreement has this insurer issue the tax invoice for your work
        (a recipient-created tax invoice), record it here instead of issuing
        your own. Check the tax treatment with your accountant.
      </p>
      {rows.length > 0 && (
        <ul className="text-sm space-y-1">
          {rows.map((r) => (
            <li key={r.id}>
              {r.rctiNumber}: {formatMoney(r.totalIncGST, treatment.country)} on{" "}
              {formatDate(new Date(r.issueDate), treatment.country)}
              {r.overrideReason ? ` (note: ${r.overrideReason})` : ""}
            </li>
          ))}
        </ul>
      )}
      {total > rows.length && (
        <p className="text-sm text-amber-700 dark:text-amber-400">
          This shows the latest {rows.length} of {total}. The older ones are kept, but not listed here.
        </p>
      )}
      <div className="grid gap-2 sm:grid-cols-2">
        <div className="space-y-1">
          <Label htmlFor="rcti-number">Insurer's invoice number</Label>
          <Input id="rcti-number" value={form.rctiNumber} onChange={(e) => setForm({ ...form, rctiNumber: e.target.value })} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="rcti-date">Date issued</Label>
          <Input id="rcti-date" type="date" value={form.issueDate} onChange={(e) => setForm({ ...form, issueDate: e.target.value })} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="rcti-amount">Amount before GST ({treatment.currency})</Label>
          <Input id="rcti-amount" inputMode="decimal" value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="rcti-gst">GST on the invoice (blank to work it out, 0 if GST-free)</Label>
          <Input id="rcti-gst" inputMode="decimal" value={form.gst} onChange={(e) => setForm({ ...form, gst: e.target.value })} />
        </div>
        <div className="space-y-1">
          <Label htmlFor="rcti-report">Job (report ID, optional)</Label>
          <Input id="rcti-report" value={form.reportId} onChange={(e) => setForm({ ...form, reportId: e.target.value })} />
        </div>
        {needsReason && (
          <div className="space-y-1 sm:col-span-2">
            <Label htmlFor="rcti-reason">Why both tax invoices stand</Label>
            <Input id="rcti-reason" value={form.overrideReason} onChange={(e) => setForm({ ...form, overrideReason: e.target.value })} />
          </div>
        )}
      </div>
      <Button onClick={save} disabled={saving}>{saving ? "Saving…" : "Record insurer invoice"}</Button>
      {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
    </section>
  );
}
