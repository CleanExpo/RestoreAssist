import { NextRequest } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { generateIICRCReportPDF } from "@/lib/generate-iicrc-report-pdf";
import { resolveOrgBrandTheme } from "@/lib/clients/brand";
import { claimSketchesToFloors } from "@/lib/reports/claim-sketch-floors";
import { appendSketchPages } from "@/lib/reports/append-sketch-pages";
import {
  photoOwnerFolders,
  prepareReportPhotos,
} from "@/lib/reports/inspection-photos-to-images";
import { appendPhotoPages } from "@/lib/reports/append-photo-pages";
import { verifyReportReaderToken } from "@/lib/report-share/access";
import { applyRateLimit, getClientIp } from "@/lib/rate-limiter";
import { apiError, fromException } from "@/lib/api-errors";
import { resolveReportFinancialReach } from "@/lib/auth/assert-tenancy";
import { isAiDraftPending } from "@/lib/reports/ai-ownership";
import { crossReferenceEvidencePhotos } from "@/lib/reports/evidence-map";
import {
  WORKSPACE_OWNER_SELECT,
  workspaceBusiness,
} from "@/lib/reports/workspace-business";
import { relationalMoistureToPdfRows } from "@/lib/reports/pdf-moisture-readings";
import { assertMoneyViewer, canSeeMoney } from "@/lib/auth/redact-money";
import {
  clientReportPdfData,
  toClientReportView,
} from "@/lib/portal/client-report-view";

/**
 * GET /api/reports/[id]/pdf
 * Generates and streams the IICRC-aligned PDF for a report.
 *
 * Auth modes:
 *   1. Authenticated user (contractor) — standard session auth
 *   2. Insurer share link — ?token=<insurerToken> query param (no login required).
 *      A link gets the client copy only (RA-8847), signed in or not.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  try {
    const { id } = await params;
    const { searchParams } = new URL(request.url);
    const shareToken = searchParams.get("token");

    let authorised = false;
    let viaShareLink = false;

    // Fetch session once; reused for both auth and rate-limit key
    const session = await getServerSession(authOptions);

    // Mode 1: insurer share token (no session required)
    if (shareToken) {
      const verified = await verifyReportReaderToken(shareToken);
      if (verified?.reportId === id) {
        authorised = true;
        viaShareLink = true;
      }
    }

    // Mode 2: authenticated session
    // RA-7769 / D-023: the PDF prints the Estimated Total Cost, so session
    // access follows the financial reach: the organisation widening stops at
    // MANAGER.
    // RA-8494: and never to a technician, even one who created the report.
    if (!authorised && session?.user?.id && (await canSeeMoney(session))) {
      const reach = await resolveReportFinancialReach(session);
      const owns = reach.ok
        ? await prisma.report.findFirst({
            where: { AND: [{ id }, reach.data] },
            select: { id: true },
          })
        : null;
      if (owns) authorised = true;
    }

    // RA-8494: a signed-in technician is refused as the money rule, not as a
    // dead session (a 401 makes many clients sign the user out); a share
    // token does not lift the rule for them (founder ruling 22/11).
    if (session?.user?.id) {
      const priceGate = await assertMoneyViewer(session);
      if (!priceGate.ok) {
        return apiError(request, {
          code: "FORBIDDEN",
          message: priceGate.reason,
          status: priceGate.status,
        });
      }
    }

    if (!authorised) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }

    // Rate limit: 10 PDFs per 5 minutes per user/IP to prevent DoS
    const rlKey = session?.user?.id ?? getClientIp(request);
    const rlError = await applyRateLimit(request, {
      windowMs: 5 * 60 * 1000,
      maxRequests: 10,
      prefix: "pdf",
      key: rlKey,
    });
    if (rlError) return rlError;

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
            // RA-7727: the header names the workspace owner's business.
            role: WORKSPACE_OWNER_SELECT.role,
            // Firm branding (setup BrandCard) → drives the report's logo + accent.
            organization: {
              select: {
                logoUrl: true,
                primaryColor: true,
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
            // The folders genuine photo uploads use (photoOwnerFolders).
            userId: true,
            workspaceId: true,
            user: { select: { organizationId: true } },
            _count: { select: { photos: true, roomObservations: true } },
            // RA-8847: the client copy lists the captured work to be done.
            scopeItems: {
              where: { isSelected: true },
              orderBy: { createdAt: "asc" },
              take: 200,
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

    if (!report) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Report not found",
        status: 404,
      });
    }

    // RA-8847: a client link gets the allow-listed client view and nothing else
    // from the record. Floor plan pages are not on the list: their pins and
    // drawing carry the technician's captions.
    const client = viaShareLink ? toClientReportView(report) : null;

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
          detailedReport: report.detailedReport?.trimStart().startsWith("{")
            ? null
            : report.detailedReport,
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
          mouldAssessment:
            report.inspection?.mouldRemediationAssessment ?? null,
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
    const theme = resolveOrgBrandTheme(report.user?.organization);
    let pdfBytes = await generateIICRCReportPDF(reportData as any, {
      theme,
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
        ownerFolders: report.inspection
          ? photoOwnerFolders(report.inspection)
          : [],
        reportId: report.id,
        totalCount: report.inspection?._count?.photos,
      },
    );
    pdfBytes = await appendPhotoPages(pdfBytes, photos, {
      propertyAddress: report.propertyAddress ?? undefined,
      reportNumber: report.reportNumber ?? undefined,
      missingCount: missing,
    });

    // RA-1331: guard against OOM on very large reports (embedded photos can
    // reach 20-50 MB). 60 MB is a generous cap — beyond that, the Vercel
    // function would likely OOM under concurrent generation.
    const MAX_PDF_BYTES = 60 * 1024 * 1024; // 60 MB
    if (pdfBytes.length > MAX_PDF_BYTES) {
      console.warn(
        `[reports/pdf] PDF too large (${Math.round(pdfBytes.length / 1024 / 1024)} MB) for report ${id}`,
      );
      return apiError(request, {
        code: "VALIDATION",
        message:
          "This report is too large to generate inline. Please reduce the number of embedded photos and try again.",
        status: 413,
      });
    }

    const filename = `RestoreAssist-${report.reportNumber ?? id}.pdf`.replace(
      /[^a-zA-Z0-9.\-_]/g,
      "-",
    );

    // Stream via ReadableStream so Vercel can use chunked transfer encoding
    // rather than buffering the entire response body before sending.
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(pdfBytes);
        controller.close();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    return fromException(request, error, { stage: "report-pdf" });
  }
}
