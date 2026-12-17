import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { validateBatchSize } from "@/lib/bulk-operations";
import { format } from "date-fns";
import { apiError, fromException } from "@/lib/api-errors";
import { applyRateLimit } from "@/lib/rate-limiter";
import { resolveReportFinancialReach } from "@/lib/auth/assert-tenancy";
import { hasActiveSubscription } from "@/lib/billing/subscription-gate";
import { isLicenceEnforcedNow } from "@/lib/licence/licence";
import { assertMoneyViewer } from "@/lib/auth/redact-money";
import { renderReportPdf } from "@/lib/reports/render-report-pdf";
import { buildReportsZip } from "@/lib/reports/build-reports-zip";
import {
  BULK_ZIP_SUMMARY_HEADER,
  encodeBulkZipSummary,
} from "@/lib/reports/bulk-zip-summary";

/**
 * POST /api/reports/bulk-export-zip
 * Body: { ids: string[] } (1 to 25 report ids). Answers a ZIP of report PDFs.
 *
 * RA-8773. This route used to ask the app for each PDF over HTTP
 * (/api/reports/[id]/download) without the sign-in cookie, was refused with
 * 401 every time, and answered "PDF generation failed". It now calls the one
 * renderer (lib/reports/render-report-pdf.ts) directly, so it makes no HTTP
 * call and must do the access checks itself. They are the checks
 * GET /api/reports/[id]/download does, in the same order, before any
 * rendering: session, price viewer, active subscription, financial reach.
 *
 * Limits, all stated here:
 *   - 25 reports per request (validateBatchSize "export-zip").
 *   - BULK_ZIP_REQUESTS_PER_HOUR requests per person per hour. This is the
 *     route's own limit; a ZIP does not spend the single-PDF limit (10 per 5
 *     minutes), so 25 reports work in one request.
 *   - 2 PDFs rendered at a time, 60 MB per PDF, 200 MB of PDFs per ZIP
 *     (lib/reports/build-reports-zip.ts).
 *
 * A partial ZIP is never silent: the X-Bulk-Export-Summary header says how
 * many PDFs were made and which failed, and the ZIP holds MISSING-REPORTS.txt.
 */

/** ZIP requests one person may make in an hour (up to 250 PDFs). */
const BULK_ZIP_REQUESTS_PER_HOUR = 10;

export async function POST(request: NextRequest) {
  try {
    // 1. Session.
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }

    // 2. RA-8494: the PDF prints prices, so only a caller who may see money
    // (never a technician).
    const priceGate = await assertMoneyViewer(session);
    if (!priceGate.ok) {
      return apiError(request, {
        code: priceGate.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN",
        message: priceGate.reason,
        status: priceGate.status,
      });
    }

    // 3. Active subscription, as for the single download.
    // A self-hosted copy has a licence instead of a plan, and export is always
    // allowed there (founder ruling 17/12/2026).
    if (!isLicenceEnforcedNow() && !(await hasActiveSubscription(session.user.id))) {
      return apiError(request, {
        code: "FORBIDDEN",
        message: "Active subscription required",
        status: 402,
      });
    }

    // 4. RA-7769 / D-023: the PDF prints the Estimated Total Cost, so the ZIP
    // follows the financial reach: the organisation widening stops at MANAGER.
    const reach = await resolveReportFinancialReach(session);
    if (!reach.ok) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: reach.reason,
        status: reach.status,
      });
    }

    // 5. The route's own limit.
    const limited = await applyRateLimit(request, {
      windowMs: 60 * 60 * 1000,
      maxRequests: BULK_ZIP_REQUESTS_PER_HOUR,
      prefix: "bulk-export-zip",
      key: session.user.id,
    });
    if (limited) return limited;

    // 6. The request.
    const body: unknown = await request.json();
    const rawIds = (body as { ids?: unknown } | null)?.ids;
    if (
      !Array.isArray(rawIds) ||
      rawIds.length === 0 ||
      !rawIds.every((id) => typeof id === "string" && id.length > 0)
    ) {
      return NextResponse.json(
        {
          error: "Invalid request",
          message: "ids must be a non-empty array of report ids",
        },
        { status: 400 },
      );
    }
    const ids = [...new Set(rawIds as string[])];

    const batchCheck = validateBatchSize(ids.length, "export-zip");
    if (!batchCheck.valid) {
      return NextResponse.json(
        { error: "Batch size exceeded", message: batchCheck.message },
        { status: 400 },
      );
    }

    // 7. Only reports inside the reach. A report of another business, or one
    // that does not exist, is not read, not included and not named.
    const reports = await prisma.report.findMany({
      where: { AND: [{ id: { in: ids } }, reach.data] },
      select: { id: true, reportNumber: true, clientName: true },
      orderBy: { createdAt: "asc" },
      take: ids.length,
    });

    if (reports.length === 0) {
      return NextResponse.json(
        {
          error: "No reports found",
          message:
            "None of the selected reports could be found, or you do not have access to them.",
        },
        { status: 404 },
      );
    }

    // 8. Render and archive.
    const { zip, summary } = await buildReportsZip(reports, {
      requested: ids.length,
      notAvailable: ids.length - reports.length,
      render: renderReportPdf,
    });

    if (!zip) {
      return NextResponse.json(
        {
          error: "PDF generation failed",
          message: `None of the ${ids.length} selected report${ids.length === 1 ? "" : "s"} could be made into a PDF.`,
          failedReports: summary.failed,
        },
        { status: 500 },
      );
    }

    // 9. The ZIP, with what it holds and what it does not.
    const filename = `RestoreAssist_PDFs_${format(new Date(), "yyyy-MM-dd_HHmmss")}.zip`;

    return new NextResponse(new Uint8Array(zip), {
      status: 200,
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Content-Length": zip.length.toString(),
        "Cache-Control": "no-store",
        [BULK_ZIP_SUMMARY_HEADER]: encodeBulkZipSummary(summary),
      },
    });
  } catch (error) {
    console.error("Error in bulk-export-zip:", error);

    if (error instanceof SyntaxError) {
      return NextResponse.json(
        { error: "Invalid JSON", message: "Failed to parse request body" },
        { status: 400 },
      );
    }

    // RA-786: do not leak error.message to clients
    return fromException(request, error, { stage: "export" });
  }
}
