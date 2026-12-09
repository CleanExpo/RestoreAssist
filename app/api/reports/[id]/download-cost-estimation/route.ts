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
  addTextDocumentToPdf,
  isStructuredReportDocument,
  STRUCTURED_REPORT_NOT_PRINTED,
  reportMetaLines,
} from "@/lib/reports/render-text-document";

// GET - Download cost estimation as PDF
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
    // RA-8494: prices only for a caller who may see money (never a technician).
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

    const costEstimation = report.costEstimationDocument || "";

    if (!costEstimation) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Cost estimation document not found. Please generate it first.",
        status: 400,
      });
    }

    // RA-8775 / RA-8796: a document stored as data is never printed as raw
    // JSON; it is refused with the reason (the renderer refuses it too).
    if (isStructuredReportDocument(costEstimation)) {
      return apiError(request, {
        code: "VALIDATION",
        message: STRUCTURED_REPORT_NOT_PRINTED,
        status: 422,
      });
    }

    // RA-8775: one renderer for every report text document (wraps, cleans, marks).
    const pdfDoc = await PDFDocument.create();
    await addTextDocumentToPdf(pdfDoc, {
      title: "Cost Estimation",
      content: costEstimation,
      metaLines: reportMetaLines(report),
      marks: { preliminary: true, aiDraftPending: isAiDraftPending(report) },
    });

    const pdfBytes = await pdfDoc.save();

    // RA-8775: a header cannot carry every character a reference can hold.
    const claimRef = safeFileNamePart(
      report.claimReferenceNumber || report.reportNumber || report.id,
    );
    const filename = `Cost-Estimation-${claimRef}.pdf`;

    return new NextResponse(Buffer.from(pdfBytes), {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="${filename}"`,
      },
    });
  } catch (error) {
    return fromException(request, error, { stage: "download-cost-estimation" });
  }
}
