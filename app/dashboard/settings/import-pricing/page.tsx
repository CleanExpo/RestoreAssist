"use client";

/**
 * Agentic onboarding phase 1 (17/12/2026): "Import your pricing and contracts".
 *
 * 1. Upload a rates spreadsheet (CSV/XLSX) or a contract PDF.
 * 2. RestoreAssist proposes a price list; every row shows where it came from.
 *    Nothing is saved yet.
 * 3. The owner edits the table, picks GST where the file didn't say, optionally
 *    links it to a client and client type, and optionally sets Xero codes.
 * 4. Save writes it all at once.
 *
 * Prices here are the owner's own proposal rows, not cost-library rates read
 * back from the server, so they are plain editable numbers (field `amount`).
 */

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type {
  ImportProposal,
  ProposedGstTreatment,
  ProposedRequirement,
} from "@/lib/onboarding-import/types";
import { CLIENT_KINDS, sourceRefOf } from "@/lib/onboarding-import/types";

type EditRow = {
  include: boolean;
  code: string;
  description: string;
  unit: string;
  amount: string;
  gst: ProposedGstTreatment;
  category: string;
  sourceRef: string;
  warnings: string[];
};

type XeroSuggestion = { category: string; accountCode: string; taxType: string };

const GST_LABEL: Record<ProposedGstTreatment, string> = {
  exclusive: "Before GST",
  inclusive: "Includes GST",
  gst_free: "GST-free",
  unknown: "Choose…",
};

const KIND_LABEL: Record<(typeof CLIENT_KINDS)[number], string> = {
  PRIVATE: "Private job",
  COMMERCIAL: "Commercial job",
  INSURER: "Insurance claim",
  OTHER: "Other",
};

export default function ImportPricingPage() {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [fileName, setFileName] = useState("");
  const [rows, setRows] = useState<EditRow[]>([]);
  const [unread, setUnread] = useState<string[]>([]);
  const [requirements, setRequirements] = useState<ProposedRequirement[]>([]);
  const [libraryName, setLibraryName] = useState("");
  const [clientId, setClientId] = useState("");
  const [clientKind, setClientKind] = useState("");
  const [xeroConnected, setXeroConnected] = useState(false);
  const [xero, setXero] = useState<XeroSuggestion[]>([]);
  const [xeroWithoutCode, setXeroWithoutCode] = useState(0);
  const [readBy, setReadBy] = useState<"ai" | "cells" | null>(null);
  const [setXeroCodes, setSetXeroCodes] = useState(false);
  const [rowErrors, setRowErrors] = useState<{ row: number; reason: string }[]>([]);

  async function upload(file: File) {
    setBusy(true);
    setMessage(null);
    setRowErrors([]);
    setRows([]);
    setRequirements([]);
    setUnread([]);
    setReadBy(null);
    try {
      const form = new FormData();
      form.append("file", file);
      const res = await fetch("/api/onboarding/import-pricing/preview", { method: "POST", body: form });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json) {
        setMessage(json?.error?.message ?? "That file couldn't be read. Nothing was saved.");
        return;
      }
      const proposal: ImportProposal = json.data.proposal;
      setFileName(proposal.fileName);
      setLibraryName(proposal.fileName.replace(/\.[^.]+$/, ""));
      setRows(
        proposal.rows.map((r) => ({
          include: true,
          code: r.code ?? "",
          description: r.description,
          unit: r.unit,
          amount: r.amount === null ? "" : String(r.amount),
          gst: r.gst,
          category: r.category,
          sourceRef: sourceRefOf(r.source),
          warnings: r.warnings,
        })),
      );
      setRequirements(proposal.requirements);
      setUnread(proposal.unread);
      setXeroConnected(Boolean(json.data.xero?.connected));
      setXero(json.data.xero?.suggestions ?? []);
      setXeroWithoutCode(json.data.xero?.withoutCode ?? 0);
      setReadBy(proposal.usedAi ? "ai" : "cells");
      setMessage(
        `Read ${proposal.rows.length} lines${proposal.skippedRows ? `, skipped ${proposal.skippedRows} headings or blanks` : ""}. Nothing is saved until you press Save.`,
      );
    } catch {
      setMessage("That file couldn't be sent. Check your connection and try again. Nothing was saved.");
    } finally {
      setBusy(false);
    }
  }

  function edit(i: number, patch: Partial<EditRow>) {
    setRows((prev) => prev.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  }

  async function save() {
    setBusy(true);
    setMessage(null);
    setRowErrors([]);
    try {
      const res = await fetch("/api/onboarding/import-pricing/confirm", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": crypto.randomUUID() },
        body: JSON.stringify({
          libraryName,
          fileName,
          rows: rows.map((r) => ({
            include: r.include,
            code: r.code || null,
            description: r.description,
            unit: r.unit,
            amount: r.amount === "" ? null : r.amount,
            gst: r.gst,
            category: r.category,
            sourceRef: r.sourceRef,
          })),
          requirements,
          clientId: clientId.trim() || undefined,
          clientKind: clientKind || undefined,
          xero: setXeroCodes ? { confirm: true, mappings: xero } : undefined,
        }),
      });
      const json = await res.json();
      if (res.status === 422) {
        setRowErrors(json?.error?.rows ?? []);
        setMessage("Some rows need a decision before saving.");
        return;
      }
      if (!res.ok) {
        setMessage(json?.error?.message ?? "Couldn't save the price list.");
        return;
      }
      setMessage(
        `Saved "${json.data.library.name}" with ${json.data.savedLines} lines${json.data.xeroCodesSaved ? ` and ${json.data.xeroCodesSaved} Xero codes` : ""}.`,
      );
      setRows([]);
    } catch {
      // The save may have gone through and only the answer been lost.
      setMessage("We couldn't confirm the save. Check your connection and press Save again. A list that is already saved won't be saved twice.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-6 p-6 max-w-6xl">
      <Card>
        <CardHeader>
          <CardTitle>Import your pricing and contracts</CardTitle>
          <CardDescription>
            Upload your rates spreadsheet (CSV or Excel) or a contract with a schedule of rates (PDF). We read it and
            show you a proposed price list with where each line came from. You check it, change anything, and then save.
            PDFs are read with your own AI key; spreadsheets don&apos;t need one.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Input
            type="file"
            accept=".csv,.xlsx,.pdf"
            disabled={busy}
            aria-label="Rates spreadsheet or contract PDF"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) void upload(f);
            }}
          />
          {message && <p className="mt-3 text-sm text-slate-700 dark:text-slate-300" role="status">{message}</p>}
          {unread.length > 0 && (
            <div role="alert" className="mt-3 text-sm text-amber-700 dark:text-amber-400">
              <p className="font-medium">Some of the file is not in this list</p>
              <ul className="list-disc pl-5">
                {unread.map((u) => (
                  <li key={u}>{u}</li>
                ))}
              </ul>
            </div>
          )}
          {readBy && (
            <p className="mt-3 text-sm text-slate-700 dark:text-slate-300">
              {readBy === "ai"
                ? "AI read this PDF and can miss a line. It can't see text inside pictures or form boxes."
                : "We read the cells only, not pictures or comments in the spreadsheet."}{" "}
              Check the list against the file before you save.
            </p>
          )}
        </CardContent>
      </Card>

      {rows.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>Check the proposed price list</CardTitle>
            <CardDescription>
              Prices are saved before GST. Rows marked &quot;Includes GST&quot; are converted using your business&apos;s
              GST rate. Untick any row you don&apos;t want.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid sm:grid-cols-3 gap-3">
              <label className="text-sm">
                Price list name
                <Input value={libraryName} onChange={(e) => setLibraryName(e.target.value)} />
              </label>
              <label className="text-sm">
                Link to client (optional, client ID)
                <Input value={clientId} onChange={(e) => setClientId(e.target.value)} placeholder="Leave blank for your standard rates" />
              </label>
              <label className="text-sm">
                Client type
                <select
                  className="mt-1 w-full rounded-md border border-slate-300 dark:border-slate-700 bg-transparent px-3 py-2"
                  value={clientKind}
                  onChange={(e) => setClientKind(e.target.value)}
                >
                  <option value="">Don&apos;t change</option>
                  {CLIENT_KINDS.map((k) => (
                    <option key={k} value={k}>
                      {KIND_LABEL[k]}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Use</TableHead>
                    <TableHead>Code</TableHead>
                    <TableHead>Description</TableHead>
                    <TableHead>Unit</TableHead>
                    <TableHead>Price</TableHead>
                    <TableHead>GST</TableHead>
                    <TableHead>Category</TableHead>
                    <TableHead>From</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((r, i) => {
                    const err = rowErrors.find((e) => e.row === i + 1);
                    return (
                      <TableRow key={i} className={err ? "bg-amber-50 dark:bg-amber-950/30" : undefined}>
                        <TableCell>
                          <input
                            type="checkbox"
                            aria-label={`Use row ${i + 1}`}
                            checked={r.include}
                            onChange={(e) => edit(i, { include: e.target.checked })}
                          />
                        </TableCell>
                        <TableCell><Input aria-label={`Code for row ${i + 1}`} className="min-w-24" value={r.code} onChange={(e) => edit(i, { code: e.target.value })} /></TableCell>
                        <TableCell>
                          <Input aria-label={`Description for row ${i + 1}`} className="min-w-56" value={r.description} onChange={(e) => edit(i, { description: e.target.value })} />
                          {(err || r.warnings.length > 0) && (
                            <p className="mt-1 whitespace-normal text-xs text-amber-700 dark:text-amber-400">
                              {err ? err.reason : r.warnings.join(". ")}
                            </p>
                          )}
                        </TableCell>
                        <TableCell><Input aria-label={`Unit for row ${i + 1}`} className="min-w-20" value={r.unit} onChange={(e) => edit(i, { unit: e.target.value })} /></TableCell>
                        <TableCell>
                          <Input aria-label={`Price for row ${i + 1}`} className="min-w-24" inputMode="decimal" value={r.amount} onChange={(e) => edit(i, { amount: e.target.value })} />
                        </TableCell>
                        <TableCell>
                          <select
                            aria-label={`GST for row ${i + 1}`}
                            className="rounded-md border border-slate-300 dark:border-slate-700 bg-transparent px-2 py-2"
                            value={r.gst}
                            onChange={(e) => edit(i, { gst: e.target.value as ProposedGstTreatment })}
                          >
                            {(Object.keys(GST_LABEL) as ProposedGstTreatment[]).map((g) => (
                              <option key={g} value={g}>{GST_LABEL[g]}</option>
                            ))}
                          </select>
                        </TableCell>
                        <TableCell><Input aria-label={`Category for row ${i + 1}`} className="min-w-28" value={r.category} onChange={(e) => edit(i, { category: e.target.value })} /></TableCell>
                        <TableCell className="text-xs text-slate-500">{r.sourceRef}</TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>

            {requirements.length > 0 && (
              <div>
                <p className="font-medium">What the contract asks of you</p>
                <ul className="list-disc pl-5 text-sm">
                  {requirements.map((q, i) => (
                    <li key={i}>
                      {q.text}{" "}
                      <span className="text-slate-500">({q.source.kind === "pdf" && q.source.page ? `p.${q.source.page}` : "contract"})</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {xeroConnected && xero.length > 0 && (
              <div className="space-y-2">
                <label className="flex items-center gap-2 text-sm font-medium">
                  <input type="checkbox" checked={setXeroCodes} onChange={(e) => setSetXeroCodes(e.target.checked)} />
                  Set these Xero account codes for the categories in this list
                </label>
                {xeroWithoutCode > 0 && (
                  <p className="text-sm text-amber-700 dark:text-amber-400">
                    These are the first {xero.length} categories. {xeroWithoutCode} more have no code here. Set those in
                    Settings, Xero mapping.
                  </p>
                )}
                <div className="grid sm:grid-cols-3 gap-2">
                  {xero.map((m, i) => (
                    <label key={m.category} className="text-sm">
                      {m.category}
                      <Input
                        value={m.accountCode}
                        onChange={(e) =>
                          setXero((prev) => prev.map((x, j) => (j === i ? { ...x, accountCode: e.target.value } : x)))
                        }
                      />
                    </label>
                  ))}
                </div>
              </div>
            )}

            <Button onClick={() => void save()} disabled={busy || !libraryName.trim()}>
              Save price list
            </Button>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
