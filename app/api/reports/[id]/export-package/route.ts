import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import {
  AUTHORITY_FORM_RENDER_INCLUDE,
  renderAuthorityFormPdf,
} from "@/lib/documents/render-authority-form";
import { PDFDocument, rgb, StandardFonts } from "pdf-lib";
import { apiError, fromException } from "@/lib/api-errors";
import { claimSketchesToFloors } from "@/lib/reports/claim-sketch-floors";
import { appendSketchPages } from "@/lib/reports/append-sketch-pages";
import {
  photoOwnerFolders,
  prepareReportPhotos,
} from "@/lib/reports/inspection-photos-to-images";
import { appendPhotoPages } from "@/lib/reports/append-photo-pages";
import { buildReportPackageZip } from "@/lib/exports/report-package-zip";
import { buildReportDocx } from "@/lib/exports/report-docx";
import {
  AI_OWNERSHIP_WATERMARK,
  isAiDraftPending,
} from "@/lib/reports/ai-ownership";
import { drawAiOwnershipWatermark } from "@/lib/reports/ai-ownership-watermark";
import { aiOwnershipExportMeta } from "@/lib/reports/ai-ownership-export-meta";
import { versionHistoryForExport } from "@/lib/reports/version-history-export";
import { assertMoneyViewer } from "@/lib/auth/redact-money";

/**
 * RA-7003: the "complete package" previously contained only the three text
 * documents + version history — no floor plans, no photos, no signed
 * authorisations. This appends all three artifact classes; every step is
 * best-effort so a broken image or form never blocks the export.
 */
async function appendArtifactsToPackage(
  pdfBytes: Uint8Array,
  report: {
    id: string;
    reportNumber: string | null;
    propertyAddress: string | null;
  },
): Promise<Uint8Array> {
  let bytes = pdfBytes;
  const pageOpts = {
    propertyAddress: report.propertyAddress ?? undefined,
    reportNumber: report.reportNumber ?? undefined,
  };

  const inspection = await prisma.inspection.findFirst({
    where: { reportId: report.id },
    select: {
      id: true,
      // The folders genuine photo uploads use (photoOwnerFolders).
      userId: true,
      workspaceId: true,
      user: { select: { organizationId: true } },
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
      console.error("[export-package] sketch pages skipped:", err);
    }
    try {
      const { photos, missing } = await prepareReportPhotos(inspection.photos, {
        inspectionId: inspection.id,
        ownerFolders: photoOwnerFolders(inspection),
        reportId: report.id,
        totalCount: inspection._count?.photos,
      });
      bytes = await appendPhotoPages(bytes, photos, {
        ...pageOpts,
        missingCount: missing,
      });
    } catch (err) {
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
          console.error(
            `[export-package] authority form ${form.id} skipped:`,
            err,
          );
        }
      }
      bytes = await target.save();
    } catch (err) {
      console.error("[export-package] authority-form merge skipped:", err);
    }
  }

  return bytes;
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

    const user = await prisma.user.findUnique({
      where: { id: session.user.id },
    });

    if (!user) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "User not found",
        status: 404,
      });
    }

    const { id } = await params;
    const { searchParams } = new URL(request.url);
    const format = searchParams.get("format") || "pdf"; // pdf, word, json, zip

    // Get the complete report
    const report = await prisma.report.findFirst({
      where: { id, userId: user.id },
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

    if (format === "word") {
      const claimReference =
        report.claimReferenceNumber || report.reportNumber || report.id;
      const docxBuffer = await buildReportDocx({
        claimReference,
        inspectionReport: inspectionReport || undefined,
        scopeOfWorks: scopeOfWorks || undefined,
        costEstimation: costEstimation || undefined,
        showAiDraftDisclaimer: showAiDraftWatermark,
      });
      return new NextResponse(new Uint8Array(docxBuffer), {
        headers: {
          "Content-Type":
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          "Content-Disposition": `attachment; filename="RestoreAssist-Package-${report.id}.docx"`,
        },
      });
    }

    if (format === "zip") {
      const pdfDoc = await PDFDocument.create();

      if (inspectionReport) {
        await addDocumentToPDF(
          pdfDoc,
          "Professional Inspection Report",
          inspectionReport,
          report,
        );
      }
      if (scopeOfWorks) {
        await addDocumentToPDF(pdfDoc, "Scope of Works", scopeOfWorks, report);
      }
      if (costEstimation) {
        await addDocumentToPDF(
          pdfDoc,
          "Cost Estimation",
          costEstimation,
          report,
        );
      }
      await addVersionHistoryToPDF(pdfDoc, versionHistory, report);

      let pdfBytes: Uint8Array = await pdfDoc.save();
      pdfBytes = await appendArtifactsToPackage(pdfBytes, report);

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
        },
      });
    }

    // Single PDF format (default)
    const pdfDoc = await PDFDocument.create();

    // Add all three documents to one PDF
    if (inspectionReport) {
      await addDocumentToPDF(
        pdfDoc,
        "Professional Inspection Report",
        inspectionReport,
        report,
      );
    }
    if (scopeOfWorks) {
      await addDocumentToPDF(pdfDoc, "Scope of Works", scopeOfWorks, report);
    }
    if (costEstimation) {
      await addDocumentToPDF(pdfDoc, "Cost Estimation", costEstimation, report);
    }

    // Add version history page
    await addVersionHistoryToPDF(pdfDoc, versionHistory, report);

    let pdfBytes: Uint8Array = await pdfDoc.save();
    pdfBytes = await appendArtifactsToPackage(pdfBytes, report);

    return new NextResponse(Buffer.from(pdfBytes), {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="RestoreAssist-Complete-Package-${report.id}.pdf"`,
      },
    });
  } catch (error) {
    return fromException(request, error, { stage: "export-package" });
  }
}

async function _generatePDFDocument(
  title: string,
  content: string,
  report: any,
): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.create();
  const page = pdfDoc.addPage([595.28, 841.89]); // A4
  const { width: _width, height } = page.getSize();

  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const boldFont = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  const headerColor = rgb(0.0, 0.63, 0.8); // Cyan
  const watermarkColor = rgb(0.9, 0.9, 0.9); // Light gray
  let yPosition = height - 60;

  // Add watermark
  page.drawText("PRELIMINARY ASSESSMENT — NOT FINAL ESTIMATE", {
    x: 50,
    y: height - 30,
    size: 12,
    font: boldFont,
    color: watermarkColor,
    opacity: 0.3,
  });

  // Add title
  page.drawText(title, {
    x: 50,
    y: yPosition,
    size: 18,
    font: boldFont,
    color: headerColor,
  });
  yPosition -= 30;

  // Add metadata
  page.drawText(
    `Claim Reference: ${report.claimReferenceNumber || report.reportNumber || "N/A"}`,
    {
      x: 50,
      y: yPosition,
      size: 10,
      font: font,
    },
  );
  yPosition -= 20;

  page.drawText(`Date Generated: ${new Date().toLocaleString("en-AU")}`, {
    x: 50,
    y: yPosition,
    size: 10,
    font: font,
  });
  yPosition -= 20;

  page.drawText(`Version: ${report.reportVersion || 1}`, {
    x: 50,
    y: yPosition,
    size: 10,
    font: font,
  });
  yPosition -= 40;

  // Add content (simplified - would need proper text wrapping in production)
  const lines = content.split("\n");
  for (const line of lines) {
    if (yPosition < 50) {
      const _newPage = pdfDoc.addPage([595.28, 841.89]);
      yPosition = height - 50;
    }

    if (line.startsWith("##")) {
      page.drawText(line.replace("##", "").trim(), {
        x: 50,
        y: yPosition,
        size: 14,
        font: boldFont,
        color: headerColor,
      });
      yPosition -= 20;
    } else if (line.trim()) {
      page.drawText(line.substring(0, 80), {
        x: 50,
        y: yPosition,
        size: 10,
        font: font,
      });
      yPosition -= 15;
    } else {
      yPosition -= 10;
    }
  }

  return await pdfDoc.save();
}

async function addDocumentToPDF(
  pdfDoc: PDFDocument,
  title: string,
  content: string,
  report: any,
) {
  let page = pdfDoc.addPage([595.28, 841.89]);
  const { width: _width, height } = page.getSize();
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const boldFont = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const headerColor = rgb(0.0, 0.63, 0.8);
  const watermarkColor = rgb(0.9, 0.9, 0.9);
  let yPosition = height - 60;

  // Add watermark
  page.drawText("PRELIMINARY ASSESSMENT — NOT FINAL ESTIMATE", {
    x: 50,
    y: height - 30,
    size: 12,
    font: boldFont,
    color: watermarkColor,
    opacity: 0.3,
  });

  if (isAiDraftPending(report)) {
    drawAiOwnershipWatermark(page, boldFont);
    page.drawText(AI_OWNERSHIP_WATERMARK.slice(0, 72), {
      x: 50,
      y: height - 45,
      size: 8,
      font: boldFont,
      color: rgb(0.7, 0.2, 0.2),
      opacity: 0.55,
    });
  }

  // Add title
  page.drawText(title, {
    x: 50,
    y: yPosition,
    size: 18,
    font: boldFont,
    color: headerColor,
  });
  yPosition -= 30;

  // Add content (simplified)
  const lines = content.split("\n");
  for (const line of lines) {
    if (yPosition < 50) {
      page = pdfDoc.addPage([595.28, 841.89]);
      yPosition = height - 50;
    }
    if (line.startsWith("##")) {
      page.drawText(line.replace("##", "").trim(), {
        x: 50,
        y: yPosition,
        size: 14,
        font: boldFont,
        color: headerColor,
      });
      yPosition -= 20;
    } else if (line.trim()) {
      const text = line.substring(0, 80);
      page.drawText(text, {
        x: 50,
        y: yPosition,
        size: 10,
        font: font,
      });
      yPosition -= 15;
    } else {
      yPosition -= 10;
    }
  }
}

async function addVersionHistoryToPDF(
  pdfDoc: PDFDocument,
  versionHistory: any[],
  _report: any,
) {
  const page = pdfDoc.addPage([595.28, 841.89]);
  const { width: _width, height } = page.getSize();
  const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const boldFont = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
  const headerColor = rgb(0.0, 0.63, 0.8);
  let yPosition = height - 60;

  page.drawText("Version History", {
    x: 50,
    y: yPosition,
    size: 18,
    font: boldFont,
    color: headerColor,
  });
  yPosition -= 30;

  versionHistory.forEach((entry: any) => {
    if (yPosition < 50) return;
    page.drawText(`Version ${entry.version}: ${entry.action}`, {
      x: 50,
      y: yPosition,
      size: 12,
      font: boldFont,
    });
    yPosition -= 20;
    page.drawText(`Date: ${new Date(entry.date).toLocaleString("en-AU")}`, {
      x: 50,
      y: yPosition,
      size: 10,
      font: font,
    });
    yPosition -= 20;
    if (entry.changedBy) {
      page.drawText(`Changed by: ${entry.changedBy}`, {
        x: 50,
        y: yPosition,
        size: 10,
        font: font,
      });
      yPosition -= 20;
    }
    yPosition -= 10;
  });
}
