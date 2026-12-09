"use client";

/**
 * AssessmentResultDisplay — renders the generated artefact set inline
 * after a successful POST. RA-1717 UI integration.
 *
 * Shape mirrors the API response from
 * /api/inspections/[id]/assessments/[type]/generate.
 */

import type {
  AssessmentReport,
  EstimateLine,
  EstimateTotals,
  ScopeItem,
  StandardCitation,
} from "@/lib/assessments/types";
import { formatLineMoney } from "@/lib/assessments/estimate-status";

export interface GenerateResultPayload {
  assessmentGenerationId: string;
  report: AssessmentReport;
  scope: { items: ScopeItem[] };
  /**
   * null when the server withheld it: a technician receives no price
   * (RA-8675, lib/auth/redact-money.ts). The report and scope still arrive.
   */
  estimate: { lines: EstimateLine[]; totals: EstimateTotals } | null;
  citations: StandardCitation[];
  meta: {
    domain: string;
    generatedAt: string;
    modelUsed: string | null;
    latencyMs: number;
    costEstimateUsd: number | null;
    workspaceId: string | null;
  };
}

export default function AssessmentResultDisplay({
  result,
  inspectionId,
  domain,
}: {
  result: GenerateResultPayload;
  inspectionId?: string;
  domain?: string;
}) {
  const estimate = result.estimate;
  // RA-8275: a blocked total is shown as blocked, never as $0.
  const totals = estimate?.totals;
  const estimateSummary =
    !totals
      ? ""
      : totals.subtotalExGst === null ||
    totals.gstTotal === null ||
    totals.totalIncGst === null
      ? `total not available: ${totals.missing?.length ?? "some"} line(s) not priced`
      : // RA-8281: currency and GST rate come from the estimate (lib/gst-rules), never a fixed "AUD".
        `${totals.currency} ex GST ${totals.subtotalExGst.toFixed(2)} · GST ${+(totals.gstRate * 100).toFixed(2)}% ${totals.gstTotal.toFixed(2)} · total ${totals.totalIncGst.toFixed(2)}`;

  function downloadJson() {
    const blob = new Blob([JSON.stringify(result, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${result.meta.domain}-${result.assessmentGenerationId}.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="border-t pt-3 mt-3 space-y-3">
      <details className="group" open>
        <summary className="cursor-pointer text-sm font-medium">
          Report ({result.report.sections.length} sections)
        </summary>
        <div className="mt-2 space-y-2">
          {result.report.sections.map((s, i) => (
            <div key={i} className="rounded border p-2 bg-muted/20">
              <div className="text-xs font-semibold">{s.heading}</div>
              <div className="text-xs text-muted-foreground whitespace-pre-wrap">
                {s.body}
              </div>
              {s.citations && s.citations.length > 0 ? (
                <div className="mt-1 text-[10px] text-muted-foreground">
                  {s.citations
                    .map((c) => `${c.standard} ${c.section}`)
                    .join(" · ")}
                </div>
              ) : null}
            </div>
          ))}
        </div>
      </details>

      <details className="group">
        <summary className="cursor-pointer text-sm font-medium">
          Scope ({result.scope.items.length} items)
        </summary>
        <div className="mt-2 overflow-x-auto rounded border">
          <table className="min-w-full text-xs">
            <thead className="bg-muted/40">
              <tr>
                <th className="px-2 py-1 text-left">Item</th>
                <th className="px-2 py-1 text-right">Qty</th>
                <th className="px-2 py-1 text-left">Unit</th>
                <th className="px-2 py-1 text-left">IICRC ref</th>
              </tr>
            </thead>
            <tbody>
              {result.scope.items.map((item, i) => (
                <tr key={i} className="border-t">
                  <td className="px-2 py-1">{item.description}</td>
                  <td className="px-2 py-1 text-right font-mono">
                    {item.quantity ?? "Needed"}
                  </td>
                  <td className="px-2 py-1">{item.unit}</td>
                  <td className="px-2 py-1 font-mono text-[10px]">
                    {item.iicrcRef}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>

      {estimate && totals ? (
      <details className="group">
        <summary className="cursor-pointer text-sm font-medium">
          Estimate ({estimateSummary})
        </summary>
        <div className="mt-2 overflow-x-auto rounded border">
          <table className="min-w-full text-xs">
            <thead className="bg-muted/40">
              <tr>
                <th className="px-2 py-1 text-left">Line</th>
                <th className="px-2 py-1 text-right">Qty</th>
                <th className="px-2 py-1 text-right">Rate</th>
                <th className="px-2 py-1 text-right">Ex GST</th>
                <th className="px-2 py-1 text-right">Inc GST</th>
              </tr>
            </thead>
            <tbody>
              {estimate.lines.map((line, i) => (
                <tr key={i} className="border-t">
                  <td className="px-2 py-1">
                    {line.description}
                    {line.pricingNote ? (
                      <span className="block text-[10px] text-muted-foreground">
                        {line.pricingNote}
                      </span>
                    ) : null}
                  </td>
                  <td className="px-2 py-1 text-right font-mono">
                    {line.quantity ?? "Needed"}
                  </td>
                  <td className="px-2 py-1 text-right font-mono">
                    {formatLineMoney(line.rate, line)}
                  </td>
                  <td className="px-2 py-1 text-right font-mono">
                    {formatLineMoney(line.lineTotalExGst, line)}
                  </td>
                  <td className="px-2 py-1 text-right font-mono">
                    {formatLineMoney(line.lineTotalIncGst, line)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {totals.basis ? (
          <p className="mt-1 text-xs text-muted-foreground">{totals.basis}</p>
        ) : null}
      </details>
      ) : (
        <p className="text-xs text-muted-foreground">
          Only an owner or manager can see prices.
        </p>
      )}

      <div className="flex flex-wrap gap-2 items-center pt-1">
        <button
          type="button"
          onClick={downloadJson}
          className="px-3 py-1.5 text-xs rounded border"
        >
          Download JSON ↓
        </button>
        {/* The PDF is priced, so its route refuses a caller with no estimate. */}
        {estimate && inspectionId && domain ? (
          <a
            href={`/api/inspections/${encodeURIComponent(inspectionId)}/assessments/${domain}/pdf`}
            className="px-3 py-1.5 text-xs rounded border hover:bg-muted/40"
          >
            Download PDF ↓
          </a>
        ) : null}
        <span className="text-[10px] text-muted-foreground">
          Persisted as{" "}
          <code className="font-mono">{result.assessmentGenerationId}</code>
          {result.meta.modelUsed
            ? ` · ${result.meta.modelUsed}`
            : " · rule-based"}{" "}
          · {result.meta.latencyMs}ms
        </span>
      </div>
    </div>
  );
}
