import { ownRecords } from "@/lib/auth/own-records";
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
import { toCsv } from "@/lib/csv/csv-cell";
import { assertMoneyViewer } from "@/lib/auth/redact-money";
import { calendarDay, hazardName, reportPeriod, reportRevenue } from "@/lib/analytics/report-period";
import { analyticsTarget, everyRow, reportFilters } from "@/lib/analytics/report-query";

const exportRequest = z.object({
  format: z.enum(["csv", "excel", "pdf"]),
  dateRange: z.object({ from: z.string(), to: z.string() }),
  userId: z.string().nullish(),
  hazardType: z.string().nullish(),
  status: z.string().nullish(),
  timeZone: z.string().nullish(),
});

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
  return withIdempotency(request, userId, async (rawBody) =>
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
    const period = body && reportPeriod({ dateRange: "custom", ...body.dateRange, timeZone: body.timeZone });
    const filters = body && reportFilters(body);
    if (!body || !period || !filters) {
      return apiError(request, {
        code: "VALIDATION",
        message:
          "Choose a format, a start date on or before the end date, and listed filters",
        status: 400,
      });
    }
    const { start, end } = period;
    const dayOf = calendarDay(body.timeZone);
    const fromDate = dayOf(start);
    const toDate = dayOf(end);

    const target = await analyticsTarget(userId, body.userId);
    if (!target.ok) return apiError(request, target);

    // Fetch reports for the date range
    const own = await ownRecords(target.userId);
    const reports = await everyRow((page, db) => db.report.findMany({
      where: {
        ...own,
        createdAt: { gte: start, lte: end },
        ...filters,
      },
      ...page,
      // Explicit select (not include) so we don't pull the ~40 @db.Text Report
      // columns; only the 8 scalars used by the export rows + 2 relations.
      select: {
        id: true,
        createdAt: true,
        title: true,
        clientName: true,
        hazardType: true,
        insuranceType: true,
        status: true,
        totalCost: true,
        estimates: {
          take: 1,
          orderBy: { createdAt: "desc" },
          select: {
            totalIncGST: true,
          },
        },
        client: {
          select: {
            name: true,
            company: true,
          },
        },
      },
    }));
    reports.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

    // Transform data for export
    const exportData = reports.map((report) => ({
      "Report ID": report.id,
      "Created Date": formatDate(dayOf(report.createdAt)),
      Title: report.title,
      Client: report.client?.name || report.clientName,
      "Hazard Type": report.hazardType || "-",
      "Insurance Type": report.insuranceType || "-",
      Status: report.status,
      Revenue: formatCurrency(reportRevenue(report)),
    }));

    if (body.format === "csv") {
      return handleCSVExport(request, exportData);
    } else if (body.format === "excel") {
      return await handleExcelExport(exportData, reports, fromDate, toDate);
    }
    return handlePDFExport(exportData, reports, fromDate, toDate);
  } catch (err) {
    return fromException(request, err, { stage: "export" });
  }
}

function handleCSVExport(
  request: NextRequest,
  data: Array<Record<string, string>>,
): NextResponse {
  if (data.length === 0) {
    return apiError(request, {
      code: "VALIDATION",
      message: "No data to export",
      status: 400,
    });
  }

  // Get headers from first row
  const headers = Object.keys(data[0]);

  // Build CSV
  const csv = toCsv([headers, ...data.map((row) => headers.map((h) => row[h]))]);

  return new NextResponse(csv, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": "attachment; filename=analytics-export.csv",
    },
  });
}

async function handleExcelExport(
  data: Array<Record<string, string>>,
  reports: any[],
  fromDate: Date,
  toDate: Date,
): Promise<NextResponse> {
  const workbook = new ExcelJS.Workbook();

  // Summary sheet
  const summarySheet = workbook.addWorksheet("Summary");
  summarySheet.columns = [
    { header: "Metric", key: "metric", width: 30 },
    { header: "Value", key: "value", width: 20 },
  ];

  const totalRevenue = reports.reduce(
    (sum, r) => sum + reportRevenue(r),
    0,
  );

  summarySheet.addRows([
    {
      metric: "Report Period",
      value: `${formatDate(fromDate)} to ${formatDate(toDate)}`,
    },
    { metric: "Total Reports", value: reports.length },
    { metric: "Total Revenue", value: formatCurrency(totalRevenue) },
    {
      metric: "Average Report Value",
      value: formatCurrency(
        reports.length > 0 ? totalRevenue / reports.length : 0,
      ),
    },
  ]);

  // Data sheet
  const dataSheet = workbook.addWorksheet("Reports");
  dataSheet.columns = Object.keys(data[0] || {}).map((key) => ({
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

function handlePDFExport(
  data: Array<Record<string, string>>,
  reports: any[],
  fromDate: Date,
  toDate: Date,
): NextResponse {
  const doc = new jsPDF();
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  let yPosition = 20;

  // Title
  doc.setFontSize(20);
  doc.text("Analytics Report", pageWidth / 2, yPosition, { align: "center" });
  yPosition += 15;

  // Date range
  doc.setFontSize(11);
  doc.text(
    `Period: ${formatDate(fromDate)} to ${formatDate(toDate)}`,
    pageWidth / 2,
    yPosition,
    { align: "center" },
  );
  yPosition += 15;

  // Summary metrics
  doc.setFontSize(12);
  doc.text("Summary Metrics", 20, yPosition);
  yPosition += 8;

  const totalRevenue = reports.reduce(
    (sum, r) => sum + reportRevenue(r),
    0,
  );

  const summaryText = [
    `Total Reports: ${reports.length}`,
    `Total Revenue: ${formatCurrency(totalRevenue)}`,
    `Average Value: ${formatCurrency(reports.length > 0 ? totalRevenue / reports.length : 0)}`,
  ];

  doc.setFontSize(10);
  summaryText.forEach((text) => {
    doc.text(text, 30, yPosition);
    yPosition += 8;
  });

  yPosition += 10;

  // Reports table
  if (data.length > 0) {
    doc.setFontSize(12);
    doc.text("Detailed Reports", 20, yPosition);
    yPosition += 10;

    const headers = Object.keys(data[0]);
    const rows = data.slice(0, 20).map((row) =>
      headers.map((h) => {
        const value = row[h];
        return value.length > 20 ? value.substring(0, 20) + "..." : value;
      }),
    );

    // Simple table (using text positioning since jsPDF table is complex)
    doc.setFontSize(9);
    const colWidths = Array(headers.length).fill(
      (pageWidth - 40) / headers.length,
    );

    headers.forEach((h, i) => {
      doc.text(h.substring(0, 15), 20 + i * colWidths[i], yPosition);
    });

    yPosition += 6;

    rows.forEach((row) => {
      if (yPosition > pageHeight - 20) {
        doc.addPage();
        yPosition = 20;
      }

      row.forEach((cell, i) => {
        doc.text(cell, 20 + i * colWidths[i], yPosition);
      });

      yPosition += 6;
    });

    if (data.length > 20) {
      yPosition += 5;
      doc.text(`... and ${data.length - 20} more reports`, 20, yPosition);
    }
  }

  const pdfBuffer = Buffer.from(doc.output("arraybuffer"));

  return new NextResponse(pdfBuffer, {
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": "attachment; filename=analytics-export.pdf",
    },
  });
}
