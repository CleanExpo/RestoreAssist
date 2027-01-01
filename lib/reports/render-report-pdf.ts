import { timeZoneReader } from "@/lib/reports/report-time-zone";
import { isStructuredReportDocument } from "@/lib/reports/render-text-document";
import { prisma } from "@/lib/prisma";
import { generateIICRCReportPDF } from "@/lib/generate-iicrc-report-pdf";
import {
  resolveOrgBrandTheme,
  type ClientBrandTheme,
} from "@/lib/clients/brand";
import { claimSketchesToFloors } from "@/lib/reports/claim-sketch-floors";
import { appendSketchPages } from "@/lib/reports/append-sketch-pages";
import { prepareReportPhotos } from "@/lib/reports/inspection-photos-to-images";
import { appendPhotoPages } from "@/lib/reports/append-photo-pages";
import { isAiDraftPending } from "@/lib/reports/ai-ownership";
import { crossReferenceEvidencePhotos } from "@/lib/reports/evidence-map";
import {
  WORKSPACE_OWNER_SELECT,
  workspaceBusiness,
} from "@/lib/reports/workspace-business";
import { NAMES_A_SCALE } from "@/lib/moisture/units";
import { relationalMoistureToPdfRows } from "@/lib/reports/pdf-moisture-readings";
import {
  clientReportPdfData,
  toClientReportView,
} from "@/lib/portal/client-report-view";
import { MAX_WORK_ITEMS } from "@/lib/portal/work-item-limit";

/**
 * The one renderer of the report PDF (RA-8773, RA-8800).
 *
 * Callers: GET /api/reports/[id]/pdf (one report), POST
 * /api/reports/bulk-export-zip (up to 25) and the job package saved when a
 * job is closed or handed over (lib/exports/job-package-zip.ts). The ZIP route
 * used to ask the app for each PDF over HTTP, without the sign-in cookie, and
 * was refused every time; the job package used to print a bare database row.
 * All of them now call this function, so there is one copy of the loading,
 * the data preparation and the layout.
 *
 * This function does NOT decide who may read the report. The PDF prints the
 * Estimated Total Cost, so every request-driven caller must first check the
 * price viewer (assertMoneyViewer or canSeeMoney) and the financial reach
 * (resolveReportFinancialReach), and apply its own rate limit.
 */

/**
 * RA-1331: guard against running out of memory on very large reports
 * (embedded photos can reach 20-50 MB). Past 60 MB the PDF is refused.
 */
export const MAX_REPORT_PDF_BYTES = 60 * 1024 * 1024; // 60 MB

export type RenderReportPdfOptions = {
  /**
   * RA-8847: a share link gets the allow-listed client view and nothing else
   * from the record. Floor plan pages are left out of it.
   */
  clientCopy?: boolean;
  /**
   * P1 #10: the handover package co-brands the report with the client's own
   * logo and colour. When omitted the contractor's firm branding is used.
   */
  theme?: ClientBrandTheme;
};

export type RenderReportPdfResult =
  | { ok: true; bytes: Uint8Array; reportNumber: string | null }
  | { ok: false; reason: "not-found" }
  | { ok: false; reason: "too-large"; sizeBytes: number };

export async function renderReportPdf(
  id: string,
  options: RenderReportPdfOptions = {},
): Promise<RenderReportPdfResult> {
  const report = await prisma.report.findUnique({
    where: { id },
    include: {
      user: {
        select: {
          name: true,
          email: true,
          businessName: true,
          businessAddress: true,
          businessABN: true,
          organizationLeftAt: true,
          organizationLeftId: true,
          // RA-7727: the header names the workspace owner's business.
          role: WORKSPACE_OWNER_SELECT.role,
          // Firm branding (setup BrandCard) → drives the report's logo + accent.
          organization: {
            select: {
              logoUrl: true,
              primaryColor: true,
              timezone: true,
              ...WORKSPACE_OWNER_SELECT.organization.select,
            },
          },
        },
      },
      client: {
        select: {
          name: true,
          email: true,
          phone: true,
          company: true,
        },
      },
      // RA-120 (PR2): per-floor sketches (underlay + annotations) embedded
      // into the report. Only floors with a rendered PNG can be drawn.
      inspection: {
        select: {
          id: true,
          // RA-7686: Section 6A (sampling & laboratory results).
          claimType: true,
          mouldRemediationAssessment: {
            select: {
              mouldConditionLevel: true,
              airSamplingRequired: true,
              samplingDate: true,
              labName: true,
              labReportReference: true,
              sporeType: true,
              sporeCountPreRemediation: true,
              sporeCountPostRemediation: true,
              outdoorBaselineCount: true,
              clearanceCriterion: true,
              iepAssessmentRequired: true,
            },
          },
          // RA-8592: storm record, printed in Sections 6D and 6E.
          stormDamageAssessment: {
            select: {
              bomEventReference: true,
              windSpeedKmh: true,
              eventType: true,
              eventTimestamp: true,
              roofMaterialType: true,
              roofDamageAreaM2: true,
              damagePenetration: true,
              waterIngressPoints: true,
              engineerClearanceRequired: true,
              emergencyTarpingCompleted: true,
              emergencyTarpingM2: true,
              emergencyTarpingTimestamp: true,
              waterCategory: true,
              asbestosRiskFlag: true,
            },
          },
          // RA-7694: Section 6C (room observations). Bounded read.
          roomObservations: {
            orderBy: { observedAt: "asc" },
            take: 500,
            select: {
              roomLabel: true,
              kind: true,
              basis: true,
              odourDescriptor: true,
              odourIntensity: true,
              odourPattern: true,
              areaM2: true,
              surface: true,
              detail: true,
              observedAt: true,
            },
          },
          _count: {
            select: {
              photos: true,
              roomObservations: true,
              // RA-9363: every reading that names its meter scale, withdrawn ones included.
              moistureReadings: { where: NAMES_A_SCALE },
            },
          },
          // RA-8847: the client copy lists the captured work to be done.
          scopeItems: {
            where: { isSelected: true },
            orderBy: { createdAt: "asc" },
            take: MAX_WORK_ITEMS,
            select: { description: true, quantity: true, unit: true },
          },
          moistureReadings: {
            where: { invalidatedAt: null },
            orderBy: { recordedAt: "asc" },
            select: {
              location: true,
              surfaceType: true,
              moistureLevel: true,
              depth: true,
              unit: true,
              isBaseline: true,
              isMonitoringPoint: true,
              recordedAt: true,
              createdAt: true,
            },
          },
          // RA-7006 Gap 6: uploaded floor-plan image, appended to the PDF.
          claimSketches: {
            select: {
              floorNumber: true,
              floorLabel: true,
              renderedPngUrl: true,
              sketchData: true,
              // RA-120 §3: moisture-overlay pins, overlaid on the sketch image
              // so the moisture map is included alongside the structural sketch.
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
              evidencePins: {
                orderBy: { createdAt: "asc" },
                take: 1000,
                select: {
                  id: true,
                  inspectionPhotoId: true,
                  nx: true,
                  ny: true,
                  caption: true,
                  sketchRoom: { select: { name: true } },
                },
              },
            },
          },
          // RA-120 (PR3): inspection evidence photos → captioned grid at the
          // end of the report.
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
            // Bounded so one large job cannot exhaust memory; photos past
            // the limit are counted and stated in the PDF.
            take: 500,
          },
        },
      },
    },
  });

  if (!report) return { ok: false, reason: "not-found" };

  // RA-8847: a client link gets the allow-listed client view and nothing else
  // from the record. Floor plan pages are not on the list: their pins and
  // drawing carry the technician's captions.
  const client = options.clientCopy ? toClientReportView(report) : null;

  // Parse JSON fields before passing to PDF generator
  const reportData = client
    ? clientReportPdfData(client)
    : {
        ...report,
        // RA-7727: header business details are the workspace owner's, whoever
        // wrote the report; the author stays the named technician.
        user: report.user && {
          ...report.user,
          ...workspaceBusiness(report.user),
        },
        // Structured Basic/Enhanced reports store JSON in detailedReport —
        // Section 7 renders a text narrative, so raw JSON must not leak into
        // the client PDF (RA-7003).
        detailedReport: isStructuredReportDocument(report.detailedReport)
          ? null
          : report.detailedReport,
        moistureScaleNamed: (report.inspection?._count?.moistureReadings ?? 0) > 0,
        moistureReadings: (() => {
          const relational = report.inspection?.moistureReadings?.length
            ? relationalMoistureToPdfRows(report.inspection.moistureReadings)
            : null;
          if (relational && relational.length > 0) return relational;
          return report.moistureReadings
            ? JSON.parse(report.moistureReadings as string)
            : null;
        })(),
        psychrometricReadings: report.psychrometricReadings
          ? JSON.parse(report.psychrometricReadings as string)
          : null,
        psychrometricAssessment: report.psychrometricAssessment
          ? JSON.parse(report.psychrometricAssessment as string)
          : null,
        // RA-8281 B1 round 13: passed on as stored; the PDF reads it through
        // readEquipmentDeploymentLog.
        equipmentSelection: report.equipmentSelection,
        scopeAreas: report.scopeAreas
          ? JSON.parse(report.scopeAreas as string)
          : null,
        claimType: report.inspection?.claimType ?? null,
        mouldAssessment: report.inspection?.mouldRemediationAssessment ?? null,
        stormAssessment: report.inspection?.stormDamageAssessment ?? null,
        roomObservations: report.inspection?.roomObservations ?? [],
        // Said in the PDF, never silent: how many were beyond the bounded read.
        roomObservationsOmitted: Math.max(
          0,
          (report.inspection?._count?.roomObservations ?? 0) -
            (report.inspection?.roomObservations?.length ?? 0),
        ),
      };

  // Brand the report with the contractor's own firm identity (logo + accent
  // colour). Falls back to RestoreAssist defaults when the org has no branding.
  const theme =
    options.theme ?? resolveOrgBrandTheme(report.user?.organization);
  let pdfBytes = await generateIICRCReportPDF(reportData as any, {
    theme,
    timeZone: await timeZoneReader()(report),
    showAiDraftWatermark: isAiDraftPending(report),
  });

  // RA-120 (PR2): embed each floor's sketch (underlay + annotations) as its
  // own page so the floor plan lives inside the canonical report. A failed
  // image fetch skips that floor — it must never block the download.
  const parsedFloors = await claimSketchesToFloors(
    client ? [] : (report.inspection?.claimSketches ?? []),
    { inspectionId: report.inspection?.id ?? "" },
  );
  const { floors, labelsByPhotoId } =
    crossReferenceEvidencePhotos(parsedFloors);
  pdfBytes = await appendSketchPages(pdfBytes, floors, {
    propertyAddress: report.propertyAddress ?? undefined,
    reportNumber: report.reportNumber ?? undefined,
  });

  // RA-120 (PR3): append the inspection's evidence photos as a captioned
  // grid. A broken image never blocks the download, and the PDF states how
  // many photos it could not include.
  const { photos, missing } = await prepareReportPhotos(
    client ? client.photos : (report.inspection?.photos ?? []),
    {
      evidenceLabelsByPhotoId: labelsByPhotoId,
      inspectionId: report.inspection?.id,
      reportId: report.id,
      totalCount: report.inspection?._count?.photos,
    },
  );
  pdfBytes = await appendPhotoPages(pdfBytes, photos, {
    propertyAddress: report.propertyAddress ?? undefined,
    reportNumber: report.reportNumber ?? undefined,
    missingCount: missing,
  });

  if (pdfBytes.length > MAX_REPORT_PDF_BYTES) {
    return { ok: false, reason: "too-large", sizeBytes: pdfBytes.length };
  }

  return {
    ok: true,
    bytes: pdfBytes,
    reportNumber: report.reportNumber ?? null,
  };
}
