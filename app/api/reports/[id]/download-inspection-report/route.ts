import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { PDFDocument } from "pdf-lib";
import { apiError, fromException } from "@/lib/api-errors";
import { assertMoneyViewer } from "@/lib/auth/redact-money";
import { resolveReportFinancialReach } from "@/lib/auth/assert-tenancy";
import { isAiDraftPending } from "@/lib/reports/ai-ownership";
import { safeFileNamePart } from "@/lib/reports/pdf-safe-text";
import {
  STRUCTURED_REPORT_NOT_PRINTED,
  addTextDocumentToPdf,
  isStructuredReportDocument,
  reportMetaLines,
} from "@/lib/reports/render-text-document";
import { storedReportToPrintableText } from "@/lib/reports/structured-report-text";

// GET - Download inspection report as PDF
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const session = await getServerSession(authOptions);

    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }
    // RA-8494: the whole answer is money; a technician is refused before any query.
    const priceGate = await assertMoneyViewer(session);
    if (!priceGate.ok) {
      return apiError(request, {
        code: priceGate.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN",
        message: priceGate.reason,
        status: priceGate.status,
      });
    }

    // RA-8775 / D-023: the document carries prices, so it follows the financial
    // reach: an owner or manager reads a colleague's report, as on the pdf route.
    const reach = await resolveReportFinancialReach(session);
    if (!reach.ok) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: reach.reason,
        status: reach.status,
      });
    }

    const { id } = await params;

    const report = await prisma.report.findFirst({
      where: { AND: [{ id }, reach.data] },
    });

    if (!report) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Report not found",
        status: 404,
      });
    }

    const inspectionReport = report.detailedReport || "";

    if (!inspectionReport) {
      return apiError(request, {
        code: "VALIDATION",
        message:
          "Inspection report document not found. Please generate it first.",
        status: 400,
      });
    }

    // RA-8775: a Basic or Enhanced report is stored as data, not text, and is
    // never printed as raw JSON. RA-8796: a restoration inspection report is
    // turned into text by the one structured-report printer and goes through
    // the same renderer below. Any other stored JSON is refused with the reason.
    let printableReport = inspectionReport;
    if (isStructuredReportDocument(inspectionReport)) {
      const structuredText = storedReportToPrintableText(inspectionReport);
      if (!structuredText) {
        return apiError(request, {
          code: "VALIDATION",
          message: STRUCTURED_REPORT_NOT_PRINTED,
          status: 422,
        });
      }
      printableReport = structuredText;
    }

    // RA-8775: one renderer for every report text document (wraps, cleans, marks).
    const pdfDoc = await PDFDocument.create();
    await addTextDocumentToPdf(pdfDoc, {
      title: "Professional Inspection Report",
      content: printableReport,
      metaLines: reportMetaLines(report),
      marks: { preliminary: true, aiDraftPending: isAiDraftPending(report) },
      signatureBlock: true,
    });

    const pdfBytes = await pdfDoc.save();

    // RA-8775: a header cannot carry every character a reference can hold.
    const claimRef = safeFileNamePart(
      report.claimReferenceNumber || report.reportNumber || report.id,
    );
    const filename = `Inspection-Report-${claimRef}.pdf`;

    return new NextResponse(Buffer.from(pdfBytes), {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="${filename}"`,
      },
    });
  } catch (error) {
    return fromException(request, error, {
      stage: "download-inspection-report",
    });
  }
}
