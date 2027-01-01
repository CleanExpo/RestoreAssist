import { refuseUnavailableClaimWriter } from "@/lib/claims/writer-guard";
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { ownRecords } from "@/lib/auth/own-records";
import { generateForensicReportPDF } from "@/lib/generate-forensic-report-pdf";
import { resolveStateInfo } from "@/lib/state-detection";
import { applyRateLimit } from "@/lib/rate-limiter";
import { apiError, fromException } from "@/lib/api-errors";
import {
  resolveWorkspaceAiKey,
  NoWorkspaceKeyError,
} from "@/lib/ai/resolve-workspace-ai-key";
import { mayExport } from "@/lib/billing/subscription-gate";
import { getLicenceStatus } from "@/lib/licence/licence";

/**
 * GET /api/reports/[id]/generate-forensic-pdf
 *
 * Generates a professional forensic inspection report PDF matching the
 * Disaster Recovery QLD format with exact layout and structure.
 */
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

    // RA-1272: tightened from 10/15min to 5/hour. Forensic PDF generates
    // via AI + heavy pdf-lib layout — both CPU and Anthropic-cost heavy.
    const rateLimited = await applyRateLimit(request, {
      windowMs: 60 * 60 * 1000,
      maxRequests: 5,
      prefix: "gen-forensic",
      key: session.user.id,
      failClosedOnUpstashError: true, // RA-6940 — fail closed on limiter-store outage
    });
    if (rateLimited) return rateLimited;

    const { id: reportId } = await params;

    // Get user with business info
    const user = await prisma.user.findUnique({
      where: { id: session.user.id },
      select: {
        id: true,
        name: true,
        email: true,
        subscriptionStatus: true,
        businessName: true,
        businessAddress: true,
        businessLogo: true,
        businessABN: true,
        businessPhone: true,
        businessEmail: true,
        // pricingConfig is passed through to the PDF generator as a
        // JSON-like object — enumerate scalars used downstream.
        pricingConfig: {
          select: {
            id: true,
            masterQualifiedNormalHours: true,
            masterQualifiedSaturday: true,
            masterQualifiedSunday: true,
            qualifiedTechnicianNormalHours: true,
            qualifiedTechnicianSaturday: true,
            qualifiedTechnicianSunday: true,
            labourerNormalHours: true,
            labourerSaturday: true,
            labourerSunday: true,
            airMoverAxialDailyRate: true,
            airMoverCentrifugalDailyRate: true,
            dehumidifierLGRDailyRate: true,
            dehumidifierDesiccantDailyRate: true,
            afdUnitLargeDailyRate: true,
            extractionTruckMountedHourlyRate: true,
            extractionElectricHourlyRate: true,
            injectionDryingSystemDailyRate: true,
            antimicrobialTreatmentRate: true,
            mouldRemediationTreatmentRate: true,
            biohazardTreatmentRate: true,
            administrationFee: true,
            callOutFee: true,
            thermalCameraUseCostPerAssessment: true,
          },
        },
      },
    });

    if (!user) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "User not found",
        status: 404,
      });
    }

    if (!(await mayExport(session.user.id))) {
      return apiError(request, {
        code: "FORBIDDEN",
        message: "Active subscription required",
        status: 402,
      });
    }

    // Get the report
    const report = await prisma.report.findUnique({
      where: { id: reportId, ...(await ownRecords(user.id)) },
      include: {
        inspection: { select: { propertyCountry: true, claimType: true } },
      },
    });

    if (!report) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Report not found",
        status: 404,
      });
    }

    // RA-8899: the forensic PDF falls through to water wording.
    const claimWriterRefusal = refuseUnavailableClaimWriter(
      request,
      "reports/[id]/generate-forensic-pdf",
      { hazardType: report.hazardType, claimType: report.inspection?.claimType },
    );
    if (claimWriterRefusal) return claimWriterRefusal;

    // Parse all stored data
    const analysis = report.technicianReportAnalysis
      ? JSON.parse(report.technicianReportAnalysis)
      : null;
    const tier1 = report.tier1Responses
      ? JSON.parse(report.tier1Responses)
      : null;
    const tier2 = report.tier2Responses
      ? JSON.parse(report.tier2Responses)
      : null;
    const tier3 = report.tier3Responses
      ? JSON.parse(report.tier3Responses)
      : null;
    const psychrometricAssessment = report.psychrometricAssessment
      ? JSON.parse(report.psychrometricAssessment)
      : null;
    const scopeAreas = report.scopeAreas ? JSON.parse(report.scopeAreas) : null;
    // RA-8281 B1 round 13: passed on as stored; nothing here reads inside it.
    const equipmentSelection: unknown = report.equipmentSelection;

    const stateInfo = resolveStateInfo({
      postcode: report.propertyPostcode,
      country: report.inspection?.propertyCountry,
    });

    // RA-6932 (P0) — resolve the workspace's own BYOK Anthropic key. Never
    // falls through to the platform ANTHROPIC_API_KEY. A keyless workspace
    // gets a hard 402 before any AI-backed standards retrieval runs.
    // Looking up standards uses AI, which is new work. An own server whose
    // licence has ended still gets its PDF, from saved data alone.
    let anthropicApiKey: string | null = null;
    try {
      if (getLicenceStatus().writable) {
        anthropicApiKey = (await resolveWorkspaceAiKey(user.id, "ANTHROPIC"))
          .apiKey;
      }
    } catch (error) {
      if (error instanceof NoWorkspaceKeyError) {
        return apiError(request, {
          code: "PAYMENT_REQUIRED",
          message: error.message,
          status: 402,
        });
      }
      throw error;
    }

    // Retrieve standards from Google Drive
    let standardsContext = "";
    if (anthropicApiKey) try {
      const { retrieveRelevantStandards, buildStandardsContextPrompt } =
        await import("@/lib/standards-retrieval");

      // Determine report type
      const retrievalReportType:
        | "mould"
        | "fire"
        | "commercial"
        | "water"
        | "general" =
        report.hazardType === "Mould"
          ? "mould"
          : report.hazardType === "Fire"
            ? "fire"
            : report.hazardType === "Commercial"
              ? "commercial"
              : "water";

      const retrievalQuery = {
        reportType: retrievalReportType,
        waterCategory: report.waterCategory as "1" | "2" | "3" | undefined,
        keywords: [
          report.waterCategory ? `Category ${report.waterCategory}` : "",
          report.waterClass ? `Class ${report.waterClass}` : "",
        ].filter(Boolean),
        materials: tier1?.T1_Q6_materialsAffected || [],
        technicianNotes: report.technicianFieldReport?.substring(0, 1000) || "",
      };

      const retrievedStandards = await retrieveRelevantStandards(
        retrievalQuery,
        anthropicApiKey,
      );

      standardsContext = buildStandardsContextPrompt(retrievedStandards);
    } catch (error: any) {
      console.error(
        "[Generate Forensic PDF] Error retrieving standards:",
        error,
      );
      // Continue without standards context - not critical for PDF generation
    }

    const { inspection, ...reportFields } = report;
    void inspection;

    // Prepare report data with all assessment report fields
    const reportData = {
      report: {
        ...reportFields,
        pricingConfig: user.pricingConfig,
        // Include all new assessment report fields
        buildingAge: report.buildingAge,
        structureType: report.structureType,
        accessNotes: report.accessNotes,
        methamphetamineScreen: report.methamphetamineScreen,
        methamphetamineTestCount: report.methamphetamineTestCount,
        biologicalMouldDetected: report.biologicalMouldDetected,
        biologicalMouldCategory: report.biologicalMouldCategory,
        phase1StartDate: report.phase1StartDate,
        phase1EndDate: report.phase1EndDate,
        phase2StartDate: report.phase2StartDate,
        phase2EndDate: report.phase2EndDate,
        phase3StartDate: report.phase3StartDate,
        phase3EndDate: report.phase3EndDate,
        insurerName: report.insurerName,
      },
      analysis,
      tier1,
      tier2,
      tier3,
      stateInfo,
      psychrometricAssessment,
      scopeAreas,
      equipmentSelection,
      standardsContext,
      businessInfo: {
        businessName: user.businessName,
        businessAddress: user.businessAddress,
        businessLogo: user.businessLogo,
        businessABN: user.businessABN,
        businessPhone: user.businessPhone,
        businessEmail: user.businessEmail,
      },
    };

    // Generate PDF
    const pdfBytes = await generateForensicReportPDF(reportData);

    // Return PDF as response
    const filename = `Forensic-Report-${report.claimReferenceNumber || report.reportNumber || reportId}.pdf`;

    return new NextResponse(Buffer.from(pdfBytes), {
      status: 200,
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Content-Length": pdfBytes.length.toString(),
      },
    });
  } catch (error: any) {
    // RA-786: do not leak error.message to clients
    return fromException(request, error, { stage: "generate-forensic-pdf" });
  }
}
