import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { applyRateLimit } from "@/lib/rate-limiter";
import ExcelJS from "exceljs";
import jsPDF from "jspdf";
import { z } from "zod";
import { notStored, withIdempotency } from "@/lib/idempotency";
import { apiError, fromException } from "@/lib/api-errors";
import { pdfText } from "@/lib/pdf-text";
import { toCsv } from "@/lib/csv/csv-cell";
import { assertMoneyViewer } from "@/lib/auth/redact-money";
import { calendarDay, cents, clientNamer, hazardName, reportPeriod, reportRevenue, totalRevenue as revenueOf } from "@/lib/analytics/report-period";
import { figuresFor, statusFilter, TargetRefused, targetReports } from "@/lib/analytics/report-query";

const exportRequest = z.strictObject({
  format: z.enum(["csv", "excel", "pdf"]),
  dateRange: z.strictObject({ from: z.string().min(1), to: z.string().min(1) }),
  /** The range the page chose, such as "30days", which decides the one before it. */
  range: z.string().min(1).nullish(),
  userId: z.string().min(1).nullish(),
  hazardType: z.string().trim().min(1).nullish(),
  status: z.string().min(1).nullish(),
  timeZone: z.string().min(1).nullish(),
  /** What the page's figures were read from. Without it the file stands alone. */
  version: z.string().min(1).nullish(),
});

const COLUMNS = [
  "Report ID",
  "Created Date",
  "Title",
  "Client",
  "Hazard Type",
  "Insurance Type",
  "Status",
  "Revenue",
] as const;
type ExportRow = Record<(typeof COLUMNS)[number], string>;

// Helper to format currency
function formatCurrency(amount: number): string {
  return `$${amount.toLocaleString("en-AU", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

// Helper to format date
function formatDate(date: Date): string {
  return date.toLocaleDateString("en-AU", {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

/** What one report is worth on average, to the cent the page gives it to. */
const averageValue = (reports: Parameters<typeof revenueOf>[0]) =>
  formatCurrency(reports.length > 0 ? cents(revenueOf(reports) / reports.length) : 0);

/** What was asked for, each with its label. */
type Asked = Array<[label: string, value: string]>;

/** The name of the clock the dates go by: the reader's, or the server's when theirs isn't known. */
function clockName(timeZone: string | null | undefined): string {
  try {
    return new Intl.DateTimeFormat("en-AU", { timeZone: timeZone || undefined }).resolvedOptions().timeZone;
  } catch {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  }
}

/** A moment as the reader's clock shows it: "27 Dec 2026, 12:00 pm". */
function momentText(at: Date, timeZone: string | null | undefined): string {
  return at.toLocaleString("en-AU", {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: clockName(timeZone),
  });
}

export async function POST(request: NextRequest) {
  const session = await getServerSession(authOptions);

  if (!session?.user?.id) {
    return apiError(request, {
      code: "UNAUTHORIZED",
      message: "Unauthorized",
      status: 401,
    });
  }
  // RA-8494: prices only for a caller who may see money (never a technician).
  const priceGate = await assertMoneyViewer(session);
  if (!priceGate.ok) {
    return apiError(request, {
      code: priceGate.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN",
      message: priceGate.reason,
      status: priceGate.status,
    });
  }
  const userId = session.user.id;

  const rateLimited = await applyRateLimit(request, {
    maxRequests: 5,
    prefix: "analytics-export",
    key: userId,
  });
  if (rateLimited) return rateLimited;

  // RA-1266: analytics export runs expensive aggregation + PDF/Excel
  // generation, so one key runs one export at a time. A later retry makes the
  // file again: it is checked afresh, and a stored copy would hold an Excel or
  // PDF file as text.
  // The ledger name is this version's own, so a file stored by an earlier one
  // is never handed back.
  return withIdempotency(request, `${userId}:fresh-file`, async (rawBody) =>
    notStored(await exportReports(request, userId, rawBody)),
  );
}

async function exportReports(
  request: NextRequest,
  userId: string,
  rawBody: string,
): Promise<NextResponse> {
  try {
    let json: unknown;
    try {
      json = rawBody ? JSON.parse(rawBody) : {};
    } catch {
      return apiError(request, {
        code: "VALIDATION",
        message: "Invalid JSON body",
        status: 400,
      });
    }
    const parsed = exportRequest.safeParse(json);
    const body = parsed.data;
    const period = body && reportPeriod({ dateRange: body.range ?? "custom", ...body.dateRange, timeZone: body.timeZone });
    const status = body && statusFilter(body.status);
    if (!body || !period || !status) {
      return apiError(request, {
        code: "VALIDATION",
        message:
          "Choose a format, a start date on or before the end date, and listed filters",
        status: 400,
      });
    }
    const { start, end } = period;
    const dayOf = calendarDay(body.timeZone);

    // Fetch reports for the date range
    const { reports, previous, version } = await figuresFor(
      targetReports(userId, body.userId),
      { hazardType: body.hazardType, status },
      period,
    );
    if (body.version && body.version !== version) {
      return apiError(request, {
        code: "CONFLICT",
        message: "These figures have changed since the page loaded",
        status: 409,
      });
    }
    reports.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

    // What the figures answer for, in the words of the page: the days alone
    // would hide the hour a period stops at and what was left out of it.
    const person =
      body.userId && body.userId !== userId
        ? await prisma.user.findUnique({ where: { id: body.userId }, select: { name: true, email: true } })
        : null;
    const asked: Asked = [
      ["Report Period", `${momentText(start, body.timeZone)} to ${momentText(end, body.timeZone)}`],
      ["Time Zone", clockName(body.timeZone)],
      ["Reports By", person ? person.name || person.email : "Your own"],
      ["Hazard Type", body.hazardType ?? "All"],
      ["Status", body.status ?? "All"],
    ];

    // Transform data for export
    const clientOf = clientNamer([...reports, ...previous]);
    const exportData: ExportRow[] = reports.map((report) => ({
      "Report ID": report.id,
      "Created Date": formatDate(dayOf(report.createdAt)),
      Title: report.title,
      Client: clientOf(report),
      "Hazard Type": hazardName(report.hazardType),
      "Insurance Type": report.insuranceType || "-",
      Status: report.status,
      Revenue: formatCurrency(reportRevenue(report)),
    }));

    if (body.format === "csv") {
      return handleCSVExport(exportData);
    } else if (body.format === "excel") {
      return await handleExcelExport(exportData, reports, asked);
    }
    return handlePDFExport(exportData, reports, asked);
  } catch (err) {
    if (err instanceof TargetRefused) return apiError(request, err.target);
    return fromException(request, err, { stage: "export" });
  }
}

function handleCSVExport(data: ExportRow[]): NextResponse {
  const csv = toCsv([[...COLUMNS], ...data.map((row) => COLUMNS.map((c) => row[c]))]);

  return new NextResponse(csv, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": "attachment; filename=analytics-export.csv",
    },
  });
}

async function handleExcelExport(
  data: ExportRow[],
  reports: any[],
  asked: Asked,
): Promise<NextResponse> {
  const workbook = new ExcelJS.Workbook();

  // Summary sheet
  const summarySheet = workbook.addWorksheet("Summary");
  summarySheet.columns = [
    { header: "Metric", key: "metric", width: 30 },
    { header: "Value", key: "value", width: 20 },
  ];

  const totalRevenue = revenueOf(reports);

  summarySheet.addRows([
    ...asked.map(([metric, value]) => ({ metric, value })),
    { metric: "Total Reports", value: reports.length },
    { metric: "Total Revenue", value: formatCurrency(totalRevenue) },
    {
      metric: "Average Report Value",
      value: averageValue(reports),
    },
  ]);

  // Data sheet
  const dataSheet = workbook.addWorksheet("Reports");
  dataSheet.columns = COLUMNS.map((key) => ({
    header: key,
    key,
    width: 18,
  }));

  if (data.length > 0) {
    dataSheet.addRows(data);

    // Format header row
    dataSheet.getRow(1).font = { bold: true, color: { argb: "FFFFFFFF" } };
    dataSheet.getRow(1).fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FF0066CC" },
    };
  }

  // Hazard distribution sheet
  const hazardSheet = workbook.addWorksheet("Hazard Analysis");
  const hazardCounts = new Map<string, number>();
  reports.forEach((r) => {
    const hazard = hazardName(r.hazardType);
    hazardCounts.set(hazard, (hazardCounts.get(hazard) || 0) + 1);
  });

  hazardSheet.columns = [
    { header: "Hazard Type", key: "type", width: 20 },
    { header: "Count", key: "count", width: 12 },
    { header: "Percentage", key: "percentage", width: 15 },
  ];

  const total = reports.length;
  const hazardRows = Array.from(hazardCounts.entries()).map(
    ([type, count]) => ({
      type,
      count,
      percentage: `${((count / total) * 100).toFixed(1)}%`,
    }),
  );

  hazardSheet.addRows(hazardRows);
  hazardSheet.getRow(1).font = { bold: true };

  // Generate buffer
  const buffer = await workbook.xlsx.writeBuffer();

  return new NextResponse(buffer, {
    headers: {
      "Content-Type":
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": "attachment; filename=analytics-export.xlsx",
    },
  });
}

const MARGIN = 14;
/** Share of the page each PDF column takes, in the order of COLUMNS. */
const COLUMN_SHARES = [16, 10, 22, 16, 10, 10, 8, 8];

const UNSHOWN_NOTE =
  "* Some letters can't be shown in this PDF. Look the report up by its Report ID, or export as Excel to see them.";

/**
 * Every report, one row each. Long text wraps inside its own column, and a new
 * page repeats the headings.
 */
function drawReportTable(doc: jsPDF, data: ExportRow[], top: number, unshownAbove: boolean): void {
  const lineHeight = 3.6;
  const gap = 2;
  const bottom = doc.internal.pageSize.getHeight() - MARGIN;
  const usable = doc.internal.pageSize.getWidth() - 2 * MARGIN;
  const total = COLUMN_SHARES.reduce((sum, share) => sum + share, 0);
  const widths = COLUMN_SHARES.map((share) => (share / total) * usable);
  const lefts = widths.map((_, i) => MARGIN + widths.slice(0, i).reduce((sum, w) => sum + w, 0));
  doc.setFontSize(8);
  let y = top;

  let unshown = unshownAbove;
  const wrap = (cells: readonly string[]): string[][] =>
    cells.map((cell, i) => {
      const { text, whole } = pdfText(cell);
      if (!whole) unshown = true;
      const shown = whole ? text : `${text || "(can't be shown)"} *`;
      return doc.splitTextToSize(shown || "-", widths[i] - gap);
    });
  const headings = wrap(COLUMNS);
  const drawHeadings = () => {
    doc.setFont("helvetica", "bold");
    headings.forEach((lines, i) => doc.text(lines, lefts[i], y));
    doc.setFont("helvetica", "normal");
    y += Math.max(...headings.map((lines) => lines.length)) * lineHeight + gap;
  };
  const newPage = () => {
    doc.addPage();
    y = MARGIN + lineHeight;
    drawHeadings();
  };

  drawHeadings();
  if (data.length === 0) doc.text("No reports in this period.", MARGIN, y);
  for (const row of data) {
    const cells = wrap(COLUMNS.map((column) => row[column]));
    const lineCount = Math.max(...cells.map((lines) => lines.length));
    if (y + (lineCount - 1) * lineHeight > bottom) newPage();
    // A row taller than a page carries on over the next.
    for (let line = 0; line < lineCount; line++) {
      if (y > bottom) newPage();
      cells.forEach((lines, i) => lines[line] && doc.text(lines[line], lefts[i], y));
      y += lineHeight;
    }
    y += gap;
  }
  if (unshown) {
    if (y > bottom) newPage();
    doc.text(UNSHOWN_NOTE, MARGIN, y);
  }
}

function handlePDFExport(
  data: ExportRow[],
  reports: any[],
  asked: Asked,
): NextResponse {
  const doc = new jsPDF({ orientation: "landscape" });
  const pageWidth = doc.internal.pageSize.getWidth();
  let yPosition = 20;

  // Title
  doc.setFontSize(20);
  doc.text("Analytics Report", pageWidth / 2, yPosition, { align: "center" });
  yPosition += 15;

  // The period and the filters
  doc.setFontSize(11);
  let unshown = false;
  for (const [label, value] of asked) {
    const { text, whole } = pdfText(value);
    if (!whole) unshown = true;
    // A long name goes over as many lines as it needs, inside the page.
    const lines: string[] = doc.splitTextToSize(
      `${label}: ${whole ? text : `${text || "(can't be shown)"} *`}`,
      pageWidth - 2 * MARGIN,
    );
    for (const line of lines) {
      if (yPosition > doc.internal.pageSize.getHeight() - MARGIN) {
        doc.addPage();
        yPosition = MARGIN + 6;
      }
      doc.text(line, pageWidth / 2, yPosition, { align: "center" });
      yPosition += 6;
    }
  }
  yPosition += 9;
  // The totals stay together, with the first of the table under them.
  if (yPosition > doc.internal.pageSize.getHeight() - 70) {
    doc.addPage();
    yPosition = 20;
  }

  // Summary metrics
  doc.setFontSize(12);
  doc.text("Summary Metrics", 20, yPosition);
  yPosition += 8;

  const totalRevenue = revenueOf(reports);

  const summaryText = [
    `Total Reports: ${reports.length}`,
    `Total Revenue: ${formatCurrency(totalRevenue)}`,
    `Average Value: ${averageValue(reports)}`,
  ];

  doc.setFontSize(10);
  summaryText.forEach((text) => {
    doc.text(text, 30, yPosition);
    yPosition += 8;
  });

  yPosition += 10;

  doc.setFontSize(12);
  doc.text("Detailed Reports", MARGIN, yPosition);
  yPosition += 8;
  drawReportTable(doc, data, yPosition, unshown);

  const pdfBuffer = Buffer.from(doc.output("arraybuffer"));

  return new NextResponse(pdfBuffer, {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": "attachment; filename=analytics-export.pdf",
    },
  });
}
