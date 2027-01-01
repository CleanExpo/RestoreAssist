/**
 * Claims Analysis Export — CSV and PDF download
 */

import jsPDF from "jspdf";
import html2canvas from "html2canvas";
import { toCsv } from "@/lib/csv/csv-cell";
import { html, setSafeHtml, type SafeHtml } from "@/lib/html/safe-html";

interface ExportIssue {
  category: string;
  elementName: string;
  description: string;
  severity: string;
  standardReference?: string;
  isBillable?: boolean;
  estimatedCost?: number | null;
  estimatedHours?: number;
  suggestedLineItem?: string;
}

interface ExportResult {
  fileName: string;
  fileId: string;
  /** The file couldn't be analysed. */
  failed?: boolean;
  issues: ExportIssue[];
  /** Null when the reader may not see prices. */
  estimatedMissingRevenue?: number | null;
}

interface ExportSummary {
  totalFiles: number;
  failedFiles?: number;
  totalIssues: number;
  /** Null when the reader may not see prices. */
  totalEstimatedMissingRevenue: number | null;
  /** Null for a score no analysis has. */
  averageScores: Record<string, number | null>;
  topIssues?: Array<{
    elementName: string;
    severity: string;
    count: number;
    totalCost: number | null;
  }>;
}

/** Null when the reader may not see prices. */
const dollars = (amount: number | null) =>
  amount === null ? "Hidden" : `$${amount.toFixed(2)}`;

const NOT_ANALYSED = "This file couldn't be analysed.";

const percent = (score: number | null) =>
  score === null ? "Not recorded" : `${score.toFixed(1)}%`;

/**
 * Export analysis results as CSV and trigger download
 */
export function exportClaimsCSV(
  results: ExportResult[],
  summary: ExportSummary,
) {
  const headers = [
    "File",
    "Category",
    "Severity",
    "Element",
    "Description",
    "Standard Reference",
    "Billable",
    "Estimated Cost",
    "Estimated Hours",
    "Suggested Line Item",
  ];

  const rows: string[][] = [];

  // Summary rows
  rows.push([
    "=== CLAIMS ANALYSIS SUMMARY ===",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
  ]);
  rows.push([
    "Total Files",
    String(summary.totalFiles),
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
  ]);
  if (summary.failedFiles) {
    rows.push(["Files that couldn't be analysed", String(summary.failedFiles), "", "", "", "", "", "", "", ""]);
  }
  rows.push([
    "Total Issues",
    String(summary.totalIssues),
    "",
    "",
    "",
    "",
    "",
    "",
    "",
    "",
  ]);
  rows.push([
    "Total Missing Revenue",
    "",
    "",
    "",
    "",
    "",
    "",
    dollars(summary.totalEstimatedMissingRevenue),
    "",
    "",
  ]);
  if (summary.averageScores) {
    Object.entries(summary.averageScores).forEach(([key, value]) => {
      rows.push([
        `Avg ${key}`,
        percent(value),
        "",
        "",
        "",
        "",
        "",
        "",
        "",
        "",
      ]);
    });
  }
  rows.push(["", "", "", "", "", "", "", "", "", ""]);
  rows.push(["DETAILED RESULTS", "", "", "", "", "", "", "", "", ""]);
  rows.push(headers);

  // Data rows
  for (const result of results) {
    if (result.failed) {
      rows.push([result.fileName, "", "", "", NOT_ANALYSED, "", "", "", "", ""]);
    }
    for (const issue of result.issues) {
      rows.push([
        result.fileName,
        issue.category.replace(/_/g, " "),
        issue.severity,
        issue.elementName,
        issue.description || "",
        issue.standardReference || "",
        issue.isBillable ? "Yes" : "No",
        issue.estimatedCost ? `$${issue.estimatedCost.toFixed(2)}` : "",
        issue.estimatedHours ? `${issue.estimatedHours.toFixed(1)}` : "",
        issue.suggestedLineItem || "",
      ]);
    }
  }

  const csvContent = toCsv(rows);
  const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `claims-analysis-${new Date().toISOString().split("T")[0]}.csv`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

const NOTHING = html``;

/**
 * Build the claims report HTML (shared by PDF and print)
 */
function buildClaimsReportHTML(
  results: ExportResult[],
  summary: ExportSummary,
  folderName?: string,
): SafeHtml {
  return html`
    <style>
      @media print {
        body > *:not(#claims-print-container) { display: none !important; }
        #claims-print-container { display: block !important; }
      }
      #claims-print-container {
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;
        padding: 40px;
        max-width: 900px;
        margin: 0 auto;
        color: #111;
        font-size: 12px;
        line-height: 1.5;
      }
      #claims-print-container h1 { font-size: 24px; margin-bottom: 4px; }
      #claims-print-container h2 { font-size: 18px; margin-top: 24px; margin-bottom: 8px; border-bottom: 2px solid #333; padding-bottom: 4px; }
      #claims-print-container h3 { font-size: 14px; margin-top: 16px; margin-bottom: 4px; }
      #claims-print-container table { width: 100%; border-collapse: collapse; margin: 8px 0; }
      #claims-print-container th, #claims-print-container td { border: 1px solid #ddd; padding: 6px 8px; text-align: left; }
      #claims-print-container th { background: #f5f5f5; font-weight: 600; }
      #claims-print-container .severity-critical { color: #dc2626; font-weight: 600; }
      #claims-print-container .severity-high { color: #ea580c; font-weight: 600; }
      #claims-print-container .severity-medium { color: #ca8a04; }
      #claims-print-container .severity-low { color: #2563eb; }
      #claims-print-container .metric { display: inline-block; margin-right: 24px; }
      #claims-print-container .metric-value { font-size: 20px; font-weight: 700; }
      #claims-print-container .metric-label { font-size: 11px; color: #666; }
      #claims-print-container .page-break { page-break-before: always; }
    </style>

    <h1>Claims Analysis Report</h1>
    <p style="color: #666; margin-bottom: 16px;">
      Generated: ${new Date().toLocaleDateString("en-AU", { year: "numeric", month: "long", day: "numeric" })}
      ${folderName ? html` | Folder: ${folderName}` : NOTHING}
    </p>

    <h2>Executive Summary</h2>
    <div style="margin: 12px 0;">
      <span class="metric">
        <span class="metric-value">${summary.totalFiles}</span>
        <br /><span class="metric-label">Documents${summary.failedFiles ? ` (${summary.failedFiles} couldn't be analysed)` : ""}</span>
      </span>
      <span class="metric">
        <span class="metric-value">${summary.totalIssues}</span>
        <br /><span class="metric-label">Issues Found</span>
      </span>
      <span class="metric">
        <span class="metric-value">${dollars(summary.totalEstimatedMissingRevenue)}</span>
        <br /><span class="metric-label">Revenue Recovery</span>
      </span>
    </div>

    ${
      summary.averageScores
        ? html`
    <table>
      <tr>
        ${Object.entries(summary.averageScores)
          .map(([k, _v]) => html`<th>${k.replace(/([A-Z])/g, " $1").trim()}</th>`)}
      </tr>
      <tr>
        ${Object.entries(summary.averageScores)
          .map(([, v]) => html`<td>${percent(v)}</td>`)}
      </tr>
    </table>
    `
        : NOTHING
    }

    ${
      summary.topIssues && summary.topIssues.length > 0
        ? html`
    <h2>Top Issues</h2>
    <table>
      <tr><th>Element</th><th>Severity</th><th>Count</th><th>Total Cost</th></tr>
      ${summary.topIssues
        .slice(0, 10)
        .map(
          (i) => html`
        <tr>
          <td>${i.elementName}</td>
          <td class="severity-${i.severity.toLowerCase()}">${i.severity}</td>
          <td>${i.count}</td>
          <td>${dollars(i.totalCost)}</td>
        </tr>
      `,
        )}
    </table>
    `
        : NOTHING
    }

    ${results
      .map(
        (r, idx) => html`
    <div class="${idx > 0 ? "page-break" : ""}">
      <h2>${r.fileName}</h2>
      ${
        r.failed
          ? NOTHING
          : html`<p>Issues: ${r.issues.length} | Revenue: ${dollars(r.estimatedMissingRevenue === undefined ? 0 : r.estimatedMissingRevenue)}</p>`
      }
      ${
        r.issues.length > 0
          ? html`
      <table>
        <tr><th>Severity</th><th>Element</th><th>Standard</th><th>Cost</th></tr>
        ${r.issues
          .map(
            (i) => html`
          <tr>
            <td class="severity-${i.severity.toLowerCase()}">${i.severity}</td>
            <td>${i.elementName}</td>
            <td>${i.standardReference || "-"}</td>
            <td>${i.estimatedCost ? "$" + i.estimatedCost.toFixed(2) : "-"}</td>
          </tr>
        `,
          )}
      </table>
      `
          : html`<p>${r.failed ? NOT_ANALYSED : "No issues found."}</p>`
      }
    </div>
    `,
      )}
  `;
}

/**
 * Generate PDF and trigger download (no print dialog)
 */
export async function exportClaimsPDF(
  results: ExportResult[],
  summary: ExportSummary,
  folderName?: string,
): Promise<void> {
  const container = document.createElement("div");
  container.id = "claims-print-container";
  setSafeHtml(
    container,
    buildClaimsReportHTML(results, summary, folderName),
  );
  container.setAttribute(
    "style",
    'position:fixed;left:-9999px;top:0;width:900px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;padding:40px;color:#111;font-size:12px;line-height:1.5;background:#fff;',
  );
  document.body.appendChild(container);

  try {
    const canvas = await html2canvas(container, {
      scale: 2,
      useCORS: true,
      logging: false,
      backgroundColor: "#ffffff",
    });
    const _imgData = canvas.toDataURL("image/png");
    const pageW = 210;
    const margin = 10;
    const contentW = pageW - margin * 2;
    const imgW = contentW;
    const _imgH = (canvas.height * contentW) / canvas.width;
    const pageH = 297;
    const contentH = pageH - margin * 2;
    const pdf = new jsPDF({
      orientation: "portrait",
      unit: "mm",
      format: "a4",
    });
    const scalePxPerMm = canvas.width / contentW;
    const sliceHeightPx = contentH * scalePxPerMm;
    const totalPages = Math.ceil(canvas.height / sliceHeightPx) || 1;
    for (let i = 0; i < totalPages; i++) {
      if (i > 0) pdf.addPage();
      const sourceY = i * sliceHeightPx;
      const sourceH = Math.min(sliceHeightPx, canvas.height - sourceY);
      const sliceCanvas = document.createElement("canvas");
      sliceCanvas.width = canvas.width;
      sliceCanvas.height = sourceH;
      const ctx = sliceCanvas.getContext("2d");
      if (ctx) {
        ctx.drawImage(
          canvas,
          0,
          sourceY,
          canvas.width,
          sourceH,
          0,
          0,
          canvas.width,
          sourceH,
        );
        const sliceData = sliceCanvas.toDataURL("image/png");
        const sliceHMm = sourceH / scalePxPerMm;
        pdf.addImage(
          sliceData,
          "PNG",
          margin,
          margin,
          imgW,
          sliceHMm,
          undefined,
          "FAST",
        );
      }
    }
    const filename = `claims-analysis-${new Date().toISOString().split("T")[0]}.pdf`;
    pdf.save(filename);
  } finally {
    const el = document.getElementById("claims-print-container");
    if (el) document.body.removeChild(el);
  }
}
