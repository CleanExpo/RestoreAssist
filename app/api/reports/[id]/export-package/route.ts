import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import {
  AUTHORITY_FORM_RENDER_INCLUDE,
  renderAuthorityFormPdf,
} from "@/lib/documents/render-authority-form";
import { PDFDocument } from "pdf-lib";
import { apiError, fromException } from "@/lib/api-errors";
import { claimSketchesToFloors } from "@/lib/reports/claim-sketch-floors";
import { appendSketchPages } from "@/lib/reports/append-sketch-pages";
import { prepareReportPhotos } from "@/lib/reports/inspection-photos-to-images";
import { appendPhotoPages } from "@/lib/reports/append-photo-pages";
import { buildReportPackageZip } from "@/lib/exports/report-package-zip";
import { buildReportDocx } from "@/lib/exports/report-docx";
import { isAiDraftPending } from "@/lib/reports/ai-ownership";
import { aiOwnershipExportMeta } from "@/lib/reports/ai-ownership-export-meta";
import { versionHistoryForExport } from "@/lib/reports/version-history-export";
import { assertMoneyViewer } from "@/lib/auth/redact-money";
import { resolveReportFinancialReach } from "@/lib/auth/assert-tenancy";
import { pdfSafeLine } from "@/lib/reports/pdf-safe-text";
import {
  STRUCTURED_REPORT_NOT_PRINTED,
  addTextDocumentToPdf,
  addVersionHistoryToPdf,
  type PageMarks,
  isStructuredReportDocument,
  stampPreliminaryMark,
} from "@/lib/reports/render-text-document";
import { storedReportToPrintableText } from "@/lib/reports/structured-report-text";

/**
 * RA-7003: the "complete package" previously contained only the three text
 * documents + version history — no floor plans, no photos, no signed
 * authorisations. This appends all three artifact classes; every step is
 * best-effort so a broken image or form never blocks the export.
 *
 * RA-8775: best-effort no longer means silent. Each part that could not be
 * added is returned in `missing`, and the package prints that list.
 */
async function appendArtifactsToPackage(
  pdfBytes: Uint8Array,
  report: {
    id: string;
    reportNumber: string | null;
    propertyAddress: string | null;
  },
): Promise<{ bytes: Uint8Array; missing: string[] }> {
  let bytes = pdfBytes;
  const missing: string[] = [];
  // RA-8775: the same cleaner as the text pages, so an address or report
  // number with a character outside the PDF font cannot fail these pages.
  const pageOpts = {
    propertyAddress: pdfSafeLine(report.propertyAddress) || undefined,
    reportNumber: pdfSafeLine(report.reportNumber) || undefined,
  };

  const inspection = await prisma.inspection.findFirst({
    where: { reportId: report.id },
    select: {
      id: true,
      _count: { select: { photos: true } },
      claimSketches: {
        select: {
          floorNumber: true,
          floorLabel: true,
          renderedPngUrl: true,
          sketchData: true,
          moisturePoints: true,
          underlayReferences: {
            select: { verifiedAt: true, verificationJson: true },
            orderBy: { createdAt: "desc" },
            take: 1,
          },
          inspection: {
            select: {
              sketchUnderlayReferences: {
                select: {
                  floorNumber: true,
                  verifiedAt: true,
                  verificationJson: true,
                },
              },
            },
          },
        },
        orderBy: { floorNumber: "asc" },
        take: 20,
      },
      photos: {
        select: {
          id: true,
          inspectionId: true,
          url: true,
          thumbnailUrl: true,
          description: true,
          location: true,
          roomType: true,
          mimeType: true,
        },
        orderBy: { timestamp: "asc" },
        take: 200,
      },
    },
  });
  if (inspection) {
    try {
      const floors = await claimSketchesToFloors(inspection.claimSketches, {
        inspectionId: inspection.id,
      });
      bytes = await appendSketchPages(bytes, floors, pageOpts);
    } catch (err) {
      missing.push("Floor plans: could not be added to this package.");
      console.error("[export-package] sketch pages skipped:", err);
    }
    try {
      const { photos, missing: missingPhotos } = await prepareReportPhotos(
        inspection.photos,
        {
          inspectionId: inspection.id,
          reportId: report.id,
          totalCount: inspection._count?.photos,
        },
      );
      bytes = await appendPhotoPages(bytes, photos, {
        ...pageOpts,
        missingCount: missingPhotos,
      });
    } catch (err) {
      missing.push("Photos: could not be added to this package.");
      console.error("[export-package] photo pages skipped:", {
        reportId: report.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // No `pdfUrl` filter. That column is read here and in lib/exports/job-package-zip.ts
  // and written NOWHERE — nothing in the codebase assigns it — so this query
  // matched zero rows on every job that has ever run, and no signed
  // authorisation was ever appended to an export package. The pages are
  // rendered here instead, through the same shared renderer the download
  // endpoint uses, which also removes an outbound HTTP request the export was
  // making to fetch back data it already had.
  const signedForms = await prisma.authorityFormInstance.findMany({
    where: { reportId: report.id, status: "COMPLETED" },
    include: AUTHORITY_FORM_RENDER_INCLUDE,
    take: 50,
  });
  if (signedForms.length > 0) {
    let failedForms = 0;
    try {
      const target = await PDFDocument.load(bytes);
      for (const form of signedForms) {
        try {
          const { bytes: formBytes } = await renderAuthorityFormPdf(form);
          const source = await PDFDocument.load(formBytes);
          const pages = await target.copyPages(source, source.getPageIndices());
          pages.forEach((page) => target.addPage(page));
        } catch (err) {
          // One unrenderable form must not cost the whole package.
          failedForms++;
          console.error(
            `[export-package] authority form ${form.id} skipped:`,
            err,
          );
        }
      }
      bytes = await target.save();
    } catch (err) {
      failedForms = signedForms.length;
      console.error("[export-package] authority-form merge skipped:", err);
    }
    if (failedForms > 0) {
      missing.push(
        `Signed authority forms: ${failedForms} of ${signedForms.length} could not be added to this package.`,
      );
    }
  }

  return { bytes, missing };
}

interface PackageDocument {
  title: string;
  content: string;
  signatureBlock?: boolean;
}

/**
 * The package PDF: the text documents, the version history, then the floor
 * plans, photos and signed forms. When any part is not in the package, a
 * first page names it. Every page carries the PRELIMINARY mark (RA-9004).
 */
async function buildPackagePdf(
  report: {
    id: string;
    reportNumber: string | null;
    propertyAddress: string | null;
  },
  documents: PackageDocument[],
  versionHistory: unknown[],
  notPrinted: string[],
  aiDraftPending: boolean,
): Promise<{ bytes: Uint8Array; notIncluded: string[] }> {
  // One set of marks for every text page of the package: the documents, the
  // version history and the notice (RA-8775).
  const marks: PageMarks = { preliminary: true, aiDraftPending };
  const pdfDoc = await PDFDocument.create();
  for (const document of documents) {
    await addTextDocumentToPdf(pdfDoc, { ...document, marks });
  }
  await addVersionHistoryToPdf(pdfDoc, versionHistory, marks);

  const textPageCount = pdfDoc.getPageCount();
  const { bytes: assembled, missing } = await appendArtifactsToPackage(
    await pdfDoc.save(),
    report,
  );
  // RA-9004: every page after the text pages, whichever drawer added it.
  const bytes = await stampPreliminaryMark(assembled, textPageCount);
  const notIncluded = [...notPrinted, ...missing];
  if (notIncluded.length === 0) return { bytes, notIncluded };

  // The notice goes first, where the reader cannot miss it.
  const withNotice = await PDFDocument.create();
  await addTextDocumentToPdf(withNotice, {
    title: "Not included in this package",
    content: notIncluded.map((line) => `- ${line}`).join("\n"),
    marks,
  });
  const source = await PDFDocument.load(bytes);
  const pages = await withNotice.copyPages(source, source.getPageIndices());
  pages.forEach((page) => withNotice.addPage(page));
  return { bytes: await withNotice.save(), notIncluded };
}

// GET - Export complete document package (PDF, Word, JSON)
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

    // RA-8775 / D-023: the package carries prices, so it follows the financial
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
    const { searchParams } = new URL(request.url);
    const format = searchParams.get("format") || "pdf"; // pdf, word, json, zip

    // Get the complete report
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

    const showAiDraftWatermark = isAiDraftPending(report);

    // Parse all data
    const inspectionReport = report.detailedReport || "";
    const scopeOfWorks = report.scopeOfWorksDocument || "";
    const costEstimation = report.costEstimationDocument || "";

    if (!inspectionReport && !scopeOfWorks && !costEstimation) {
      return apiError(request, {
        code: "VALIDATION",
        message:
          "No documents available to export. Please generate reports first.",
        status: 400,
      });
    }

    // Build version history
    const storedVersionHistory = report.versionHistory
      ? JSON.parse(report.versionHistory)
      : [{ version: 1, date: report.createdAt, action: "Initial creation" }];
    const versionHistory = versionHistoryForExport(storedVersionHistory);

    // Build raw data export
    const rawDataExport = {
      reportId: report.id,
      claimReference: report.claimReferenceNumber || report.reportNumber,
      generatedAt: new Date().toISOString(),
      version: report.reportVersion || 1,
      ownership: aiOwnershipExportMeta(report),
      initialData: {
        clientName: report.clientName,
        propertyAddress: report.propertyAddress,
        propertyPostcode: report.propertyPostcode,
        claimReferenceNumber: report.claimReferenceNumber,
        incidentDate: report.incidentDate,
        technicianAttendanceDate: report.technicianAttendanceDate,
        technicianName: report.technicianName,
        technicianFieldReport: report.technicianFieldReport,
      },
      analysis: report.technicianReportAnalysis
        ? JSON.parse(report.technicianReportAnalysis)
        : null,
      tier1Responses: report.tier1Responses
        ? JSON.parse(report.tier1Responses)
        : null,
      tier2Responses: report.tier2Responses
        ? JSON.parse(report.tier2Responses)
        : null,
      tier3Responses: report.tier3Responses
        ? JSON.parse(report.tier3Responses)
        : null,
      scopeData: report.scopeOfWorksData
        ? JSON.parse(report.scopeOfWorksData)
        : null,
      costData: report.costEstimationData
        ? JSON.parse(report.costEstimationData)
        : null,
      versionHistory,
    };

    if (format === "json") {
      return NextResponse.json(rawDataExport, {
        headers: {
          "Content-Type": "application/json",
          "Content-Disposition": `attachment; filename="RestoreAssist-Export-${report.id}.json"`,
        },
      });
    }

    // RA-8775: a document stored as data is never printed as raw JSON.
    // RA-8796: a Basic or Enhanced inspection report (stored as a structured
    // restoration_inspection_report object) is printed as text by the one
    // structured-report printer. Any other stored JSON is left out and the
    // package says so.
    const documents: PackageDocument[] = [];
    const notPrinted: string[] = [];
    for (const candidate of [
      {
        title: "Professional Inspection Report",
        content: inspectionReport,
        signatureBlock: true,
      },
      { title: "Scope of Works", content: scopeOfWorks },
      { title: "Cost Estimation", content: costEstimation },
    ]) {
      if (!candidate.content) continue;
      if (!isStructuredReportDocument(candidate.content)) {
        documents.push(candidate);
        continue;
      }
      const structuredText =
        candidate.title === "Professional Inspection Report"
          ? storedReportToPrintableText(candidate.content)
          : null;
      if (structuredText) {
        documents.push({ ...candidate, content: structuredText });
      } else {
        notPrinted.push(`${candidate.title}: ${STRUCTURED_REPORT_NOT_PRINTED}`);
      }
    }
    if (documents.length === 0) {
      return apiError(request, {
        code: "VALIDATION",
        message: `No printable documents to export. ${STRUCTURED_REPORT_NOT_PRINTED}`,
        status: 422,
      });
    }
    const textOf = (title: string) =>
      documents.find((document) => document.title === title)?.content;

    if (format === "word") {
      const claimReference =
        report.claimReferenceNumber || report.reportNumber || report.id;
      const docxBuffer = await buildReportDocx({
        claimReference,
        inspectionReport: textOf("Professional Inspection Report"),
        scopeOfWorks: textOf("Scope of Works"),
        costEstimation: textOf("Cost Estimation"),
        showAiDraftDisclaimer: showAiDraftWatermark,
        notIncluded: notPrinted,
      });
      return new NextResponse(new Uint8Array(docxBuffer), {
        headers: {
          "Content-Type":
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          "Content-Disposition": `attachment; filename="RestoreAssist-Package-${report.id}.docx"`,
        },
      });
    }

    // One builder for the PDF and for the PDF inside the ZIP.
    const { bytes: pdfBytes, notIncluded } = await buildPackagePdf(
      report,
      documents,
      versionHistory,
      notPrinted,
      showAiDraftWatermark,
    );

    if (format === "zip") {
      const zipBuffer = await buildReportPackageZip([
        {
          name: `RestoreAssist-Package-${report.id}.pdf`,
          buffer: Buffer.from(pdfBytes),
        },
        {
          name: `RestoreAssist-Export-${report.id}.json`,
          buffer: Buffer.from(JSON.stringify(rawDataExport, null, 2), "utf8"),
        },
      ]);

      return new NextResponse(new Uint8Array(zipBuffer), {
        headers: {
          "Content-Type": "application/zip",
          "Content-Disposition": `attachment; filename="RestoreAssist-Complete-Package-${report.id}.zip"`,
          "X-Package-Not-Included": String(notIncluded.length),
        },
      });
    }

    // Single PDF format (default)
    return new NextResponse(Buffer.from(pdfBytes), {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="RestoreAssist-Complete-Package-${report.id}.pdf"`,
        "X-Package-Not-Included": String(notIncluded.length),
      },
    });
  } catch (error) {
    return fromException(request, error, { stage: "export-package" });
  }
}
