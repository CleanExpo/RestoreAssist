"use client";

/**
 * Gap 3 (17/12/2026) — record consumables used and receipts on the job, from
 * the field. Technicians see names and what was recorded, never a price; the
 * server decides that (app/api/inspections/[id]/job-items).
 */
import { useCallback, useEffect, useState } from "react";
import toast from "react-hot-toast";
import { apiErrorMessage } from "@/lib/api-error-message";

interface Usage {
  id: string;
  name: string;
  quantity: number;
  billedInvoiceId: string | null;
}
interface Receipt {
  id: string;
  description: string;
  supplier: string | null;
  photoId: string | null;
  billedInvoiceId: string | null;
}

export function JobConsumablesPanel({ inspectionId }: { inspectionId: string }) {
  const [list, setList] = useState<{ name: string }[]>([]);
  const [usages, setUsages] = useState<Usage[]>([]);
  const [receipts, setReceipts] = useState<Receipt[]>([]);
  const [name, setName] = useState("");
  const [qty, setQty] = useState("1");
  const [desc, setDesc] = useState("");
  const [supplier, setSupplier] = useState("");
  const [amount, setAmount] = useState("");
  const [gstIncluded, setGstIncluded] = useState(true);
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const base = `/api/inspections/${inspectionId}/job-items`;

  const load = useCallback(async () => {
    try {
      const res = await fetch(base);
      if (!res.ok) return;
      const { data } = await res.json();
      setList(data.consumables ?? []);
      setUsages(data.usages ?? []);
      setReceipts(data.receipts ?? []);
    } catch {
      // The rest of the field screen keeps working.
    }
  }, [base]);

  useEffect(() => {
    load();
  }, [load]);

  const failed = async (res: Response, fallback: string) => {
    const data = await res.json().catch(() => null);
    toast.error(apiErrorMessage(data) ?? fallback);
  };

  const addUsage = async () => {
    setBusy(true);
    try {
      const res = await fetch(base, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "consumable", name, quantity: Number(qty) }),
      });
      if (!res.ok) return failed(res, "Could not record the consumable");
      setName("");
      setQty("1");
      await load();
    } finally {
      setBusy(false);
    }
  };

  const addReceipt = async () => {
    setBusy(true);
    try {
      let photoId: string | null = null;
      if (file) {
        const form = new FormData();
        form.append("file", file);
        form.append("location", "Receipt");
        const up = await fetch(`/api/inspections/${inspectionId}/photos`, { method: "POST", body: form });
        if (!up.ok) return failed(up, "Could not upload the receipt photo");
        photoId = (await up.json())?.photo?.id ?? null;
      }
      const res = await fetch(base, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: "receipt",
          description: desc,
          supplier: supplier || undefined,
          amount: Number(amount),
          gstIncluded,
          photoId,
        }),
      });
      if (!res.ok) return failed(res, "Could not record the receipt");
      setDesc("");
      setSupplier("");
      setAmount("");
      setFile(null);
      await load();
    } finally {
      setBusy(false);
    }
  };

  const remove = async (kind: "consumable" | "receipt", itemId: string) => {
    const res = await fetch(`${base}?kind=${kind}&itemId=${encodeURIComponent(itemId)}`, {
      method: "DELETE",
    });
    if (!res.ok) return failed(res, "Could not remove it");
    await load();
  };

  const input =
    "w-full px-2 py-1.5 border border-slate-300 dark:border-slate-600 rounded bg-white dark:bg-slate-700 text-sm";

  return (
    <section className="mt-6 space-y-6" aria-labelledby="job-items-heading">
      <h2 id="job-items-heading" className="text-lg font-semibold text-slate-900 dark:text-white">
        Consumables and receipts
      </h2>

      <div className="space-y-2">
        <label className="block text-sm text-slate-700 dark:text-slate-200">
          Consumable used
          <input
            list="job-consumables-list"
            value={name}
            onChange={(e) => setName(e.target.value)}
            className={input}
          />
        </label>
        <datalist id="job-consumables-list">
          {list.map((c) => (
            <option key={c.name} value={c.name} />
          ))}
        </datalist>
        <label className="block text-sm text-slate-700 dark:text-slate-200">
          Quantity
          <input type="number" min={0} step="any" value={qty} onChange={(e) => setQty(e.target.value)} className={input} />
        </label>
        <button
          type="button"
          onClick={addUsage}
          disabled={busy || !name.trim() || !(Number(qty) > 0)}
          className="px-3 py-1.5 rounded bg-brand-harbour-500 text-white text-sm disabled:opacity-50"
        >
          Record consumable
        </button>
        <ul className="text-sm text-slate-700 dark:text-slate-300">
          {usages.map((u) => (
            <li key={u.id} className="flex justify-between py-1">
              <span>
                {u.quantity} × {u.name}
              </span>
              {u.billedInvoiceId ? (
                <span className="text-slate-500">Billed</span>
              ) : (
                <button type="button" onClick={() => remove("consumable", u.id)} className="underline">
                  Remove
                </button>
              )}
            </li>
          ))}
        </ul>
      </div>

      <div className="space-y-2">
        <label className="block text-sm text-slate-700 dark:text-slate-200">
          Receipt for
          <input value={desc} onChange={(e) => setDesc(e.target.value)} placeholder="Tip fee, hardware" className={input} />
        </label>
        <label className="block text-sm text-slate-700 dark:text-slate-200">
          Supplier (optional)
          <input value={supplier} onChange={(e) => setSupplier(e.target.value)} className={input} />
        </label>
        <label className="block text-sm text-slate-700 dark:text-slate-200">
          Amount paid
          <input type="number" min={0} step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} className={input} />
        </label>
        <label className="flex items-center gap-2 text-sm text-slate-700 dark:text-slate-200">
          <input type="checkbox" checked={gstIncluded} onChange={(e) => setGstIncluded(e.target.checked)} />
          The amount includes GST
        </label>
        <label className="block text-sm text-slate-700 dark:text-slate-200">
          Photo of the receipt
          <input
            type="file"
            accept="image/*"
            capture="environment"
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
            className="block mt-1 text-sm"
          />
        </label>
        <button
          type="button"
          onClick={addReceipt}
          disabled={busy || !desc.trim() || !(Number(amount) > 0)}
          className="px-3 py-1.5 rounded bg-brand-harbour-500 text-white text-sm disabled:opacity-50"
        >
          Record receipt
        </button>
        <ul className="text-sm text-slate-700 dark:text-slate-300">
          {receipts.map((r) => (
            <li key={r.id} className="flex justify-between py-1">
              <span>
                {r.description}
                {r.supplier ? `, ${r.supplier}` : ""}
                {r.photoId ? " (photo attached)" : ""}
              </span>
              {r.billedInvoiceId ? (
                <span className="text-slate-500">Billed</span>
              ) : (
                <button type="button" onClick={() => remove("receipt", r.id)} className="underline">
                  Remove
                </button>
              )}
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
