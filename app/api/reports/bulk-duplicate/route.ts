import { reportNumberPrefix } from "@/lib/claims/claim-profiles";
import { NextRequest, NextResponse } from "next/server";
import { ReportStatus } from "@prisma/client";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { canCreateBulkReports } from "@/lib/report-limits";
import {
  rateLimit,
  validateReportIds,
  validateBatchSize,
  deductBulkCredits,
  refundBulkCredits,
  getUnauthorizedReportIds,
} from "@/lib/bulk-operations";
import { apiError, fromException } from "@/lib/api-errors";

interface BulkDuplicateRequest {
  ids: string[];
  options?: {
    inspectionDate?: string;
    status?: string;
    appendText?: string;
  };
}

export async function POST(request: NextRequest) {
  try {
    // 1. Authenticate
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }

    // 2. Rate limit check
    const rateLimitCheck = rateLimit(session.user.id, "bulk-duplicate");
    if (!rateLimitCheck.allowed) {
      return NextResponse.json(
        {
          error: "Rate limit exceeded",
          retryAfter: rateLimitCheck.retryAfter,
          message: `You can perform 10 bulk operations per hour. Please try again in ${rateLimitCheck.retryAfter} seconds.`,
        },
        { status: 429 },
      );
    }

    // 3. Parse request
    const { ids, options }: BulkDuplicateRequest = await request.json();

    if (!ids || !Array.isArray(ids) || ids.length === 0) {
      return NextResponse.json(
        { error: "Invalid request", message: "ids must be a non-empty array" },
        { status: 400 },
      );
    }

    // 4. Validate batch size
    const batchCheck = validateBatchSize(ids.length, "duplicate");
    if (!batchCheck.valid) {
      return NextResponse.json(
        { error: "Batch size exceeded", message: batchCheck.message },
        { status: 400 },
      );
    }

    // 5. Check credits/permissions
    const bulkCheckResult = await canCreateBulkReports(
      session.user.id,
      ids.length,
    );
    if (!bulkCheckResult.allowed) {
      return NextResponse.json(
        {
          error: "Insufficient permissions",
          message: bulkCheckResult.reason,
          upgradeRequired: true,
        },
        { status: 403 },
      );
    }

    // 6. Validate user owns all reports
    const ownedIds = await validateReportIds(ids, session.user.id);
    const unauthorizedIds = await getUnauthorizedReportIds(
      ids,
      session.user.id,
    );

    if (ownedIds.length === 0) {
      return NextResponse.json(
        {
          error: "No valid reports found",
          message: "You do not own any of the specified reports",
        },
        { status: 403 },
      );
    }

    // 7. Fetch reports to duplicate
    const reportsToClone = await prisma.report.findMany({
      where: {
        id: { in: ownedIds },
      },
      take: ownedIds.length,
    });

    if (reportsToClone.length === 0) {
      return NextResponse.json(
        {
          error: "No reports found",
          message: "Unable to retrieve report data",
        },
        { status: 404 },
      );
    }

    // 8. Prepare duplication data
    const appendText = options?.appendText || "(Copy)";
    const newStatus = options?.status || undefined;
    const newInspectionDate = options?.inspectionDate
      ? new Date(options.inspectionDate)
      : undefined;

    const _errors: Array<{ reportId: string; error: string }> = [];
    const newReportIds: string[] = [];

    // 8b. Reserve trial credits BEFORE creating anything.
    //
    // TOCTOU fix: `canCreateBulkReports` (step 5) only *reads* the balance, and
    // the actual deduct used to run *after* the (expensive) create transaction
    // with an unconditional decrement. Two concurrent bulk jobs could both pass
    // the read-check, both create, and both decrement → `creditsRemaining` goes
    // negative / reports over-issued. We now reserve the exact number of credits
    // up front via an atomic guarded decrement (see `deductBulkCredits`). If the
    // reservation fails, no reports are created and no credits are spent.
    //
    // Only TRIAL users consume credits here; ACTIVE subscribers are metered by
    // monthly usage (incremented post-create) and reservation is a no-op for them.
    const { getEffectiveSubscription } =
      await import("@/lib/organization-credits");
    const effectiveSub = await getEffectiveSubscription(session.user.id);
    const isTrial = effectiveSub?.subscriptionStatus === "TRIAL";

    let creditsRemaining = effectiveSub?.creditsRemaining || 0;
    let creditsUsed = 0;

    if (isTrial) {
      const reservation = await deductBulkCredits(
        session.user.id,
        reportsToClone.length,
        "bulk-duplicate",
      );
      if (!reservation.success) {
        return NextResponse.json(
          {
            error: "Insufficient credits",
            message: `Insufficient trial report credits to duplicate ${reportsToClone.length} report${reportsToClone.length === 1 ? "" : "s"}.`,
            upgradeRequired: true,
          },
          { status: 403 },
        );
      }
      creditsRemaining = reservation.creditsRemaining;
      // Trial full plan: a trial with too few credits is reserved uncharged
      // (charged 0), so a failed duplication refunds exactly what was taken.
      creditsUsed = reservation.charged;
    }

    // 9. Execute duplications in transaction
    try {
      const createdReports = await prisma.$transaction(
        reportsToClone.map((report) =>
          prisma.report.create({
            data: {
              // Copy all fields from original
              title: report.title,
              description: report.description,
              clientName: report.clientName,
              propertyAddress: report.propertyAddress,
              hazardType: report.hazardType,
              insuranceType: report.insuranceType,
              totalCost: report.totalCost,
              clientContactDetails: report.clientContactDetails,
              propertyPostcode: report.propertyPostcode,
              claimReferenceNumber: report.claimReferenceNumber,
              incidentDate: report.incidentDate,
              technicianAttendanceDate: report.technicianAttendanceDate,
              technicianName: report.technicianName,
              technicianFieldReport: report.technicianFieldReport,
              propertyId: report.propertyId,
              jobNumber: report.jobNumber,
              reportInstructions: report.reportInstructions,
              builderDeveloperCompanyName: report.builderDeveloperCompanyName,
              builderDeveloperContact: report.builderDeveloperContact,
              builderDeveloperAddress: report.builderDeveloperAddress,
              builderDeveloperPhone: report.builderDeveloperPhone,
              ownerManagementContactName: report.ownerManagementContactName,
              ownerManagementPhone: report.ownerManagementPhone,
              ownerManagementEmail: report.ownerManagementEmail,
              lastInspectionDate: report.lastInspectionDate,
              buildingChangedSinceLastInspection:
                report.buildingChangedSinceLastInspection,
              structureChangesSinceLastInspection:
                report.structureChangesSinceLastInspection,
              previousLeakage: report.previousLeakage,
              emergencyRepairPerformed: report.emergencyRepairPerformed,
              reportDepthLevel: report.reportDepthLevel,
              reportVersion: report.reportVersion,
              technicianReportAnalysis: report.technicianReportAnalysis,
              tier1Responses: report.tier1Responses,
              tier2Responses: report.tier2Responses,
              tier3Responses: report.tier3Responses,
              scopeOfWorksDocument: report.scopeOfWorksDocument,
              scopeOfWorksData: report.scopeOfWorksData,
              costEstimationDocument: report.costEstimationDocument,
              costEstimationData: report.costEstimationData,
              versionHistory: report.versionHistory,
              geographicIntelligence: report.geographicIntelligence,
              validationWarnings: report.validationWarnings,
              validationErrors: report.validationErrors,
              waterCategory: report.waterCategory,
              waterClass: report.waterClass,
              sourceOfWater: report.sourceOfWater,
              affectedArea: report.affectedArea,
              safetyHazards: report.safetyHazards,
              equipmentUsed: report.equipmentUsed,
              dryingPlan: report.dryingPlan,
              buildingAge: report.buildingAge,
              structureType: report.structureType,
              accessNotes: report.accessNotes,
              methamphetamineScreen: report.methamphetamineScreen,
              methamphetamineTestCount: report.methamphetamineTestCount,
              biologicalMouldDetected: report.biologicalMouldDetected,
              biologicalMouldCategory: report.biologicalMouldCategory,
              insurerName: report.insurerName,
              structuralDamage: report.structuralDamage,
              contentsDamage: report.contentsDamage,
              hvacAffected: report.hvacAffected,
              electricalHazards: report.electricalHazards,
              microbialGrowth: report.microbialGrowth,
              dehumidificationCapacity: report.dehumidificationCapacity,
              airmoversCount: report.airmoversCount,
              targetHumidity: report.targetHumidity,
              targetTemperature: report.targetTemperature,
              estimatedDryingTime: report.estimatedDryingTime,
              equipmentPlacement: report.equipmentPlacement,

              // Monitoring Data
              psychrometricReadings: report.psychrometricReadings,
              moistureReadings: report.moistureReadings,

              // Psychrometric Assessment Data (Equipment Tools)
              psychrometricAssessment: report.psychrometricAssessment,
              scopeAreas: report.scopeAreas,
              equipmentSelection: report.equipmentSelection,
              equipmentCostTotal: report.equipmentCostTotal,
              estimatedDryingDuration: report.estimatedDryingDuration,

              // Compliance Documentation
              safetyPlan: report.safetyPlan,
              containmentSetup: report.containmentSetup,
              decontaminationProcedures: report.decontaminationProcedures,
              postRemediationVerification: report.postRemediationVerification,

              // Insurance Information
              propertyCover: report.propertyCover,
              contentsCover: report.contentsCover,
              liabilityCover: report.liabilityCover,
              businessInterruption: report.businessInterruption,
              additionalCover: report.additionalCover,

              // AI-Generated Detailed Report
              detailedReport: report.detailedReport,

              // Timeline Estimation Data
              phase1StartDate: report.phase1StartDate,
              phase1EndDate: report.phase1EndDate,
              phase2StartDate: report.phase2StartDate,
              phase2EndDate: report.phase2EndDate,
              phase3StartDate: report.phase3StartDate,
              phase3EndDate: report.phase3EndDate,

              // Document URLs - Set to null for duplicates (new reports need new files)
              excelReportUrl: null,
              inspectionPdfUrl: null,

              // Set new values
              status: newStatus
                ? (newStatus.toUpperCase() as ReportStatus)
                : report.status,
              inspectionDate: newInspectionDate || report.inspectionDate,
              reportNumber: `${report.reportNumber || reportNumberPrefix(report.hazardType)} ${appendText}`,
              userId: session.user.id,
              clientId: report.clientId,
            },
          }),
        ),
      );

      // 10. Add created report IDs to response
      createdReports.forEach((report) => {
        newReportIds.push(report.id);
      });

      // 11. Track usage for each duplicated report.
      // TRIAL credits were already reserved atomically in step 8b (before the
      // create), so there is nothing to deduct here. ACTIVE subscribers are
      // metered by monthly usage, incremented now that the reports exist.
      if (effectiveSub?.subscriptionStatus === "ACTIVE") {
        // Increment monthly usage on admin's account
        const { incrementReportUsage } = await import("@/lib/report-limits");
        for (let i = 0; i < createdReports.length; i++) {
          await incrementReportUsage(session.user.id);
        }
      }

      // Track usage for manager and creator for each report (without deducting credits again)
      const reportLimits = (await import("@/lib/report-limits")) as any;
      const trackUsageOnly = reportLimits.trackUsageOnly ?? (async () => {});
      for (let i = 0; i < createdReports.length; i++) {
        await trackUsageOnly(session.user.id);
      }

      // 12. Return success response
      return NextResponse.json(
        {
          success: true,
          duplicated: createdReports.length,
          failed:
            unauthorizedIds.length +
            (reportsToClone.length - createdReports.length),
          creditsUsed,
          creditsRemaining,
          newReportIds,
          warnings:
            unauthorizedIds.length > 0
              ? [
                  {
                    type: "unauthorized",
                    count: unauthorizedIds.length,
                    message: `You do not own ${unauthorizedIds.length} of the requested reports`,
                  },
                ]
              : [],
        },
        { status: 200 },
      );
    } catch (transactionError) {
      console.error(
        "Transaction error during bulk duplicate:",
        transactionError,
      );

      // Compensate: the create transaction is all-or-nothing, so no reports
      // were issued. Refund the trial credits reserved in step 8b so a failed
      // duplication never burns credits.
      if (isTrial && creditsUsed > 0) {
        await refundBulkCredits(session.user.id, creditsUsed);
      }

      return NextResponse.json(
        {
          success: false,
          duplicated: 0,
          failed: ids.length,
          error: "Bulk duplication failed",
          message: "Unable to duplicate reports",
          details:
            "An error occurred while duplicating reports. No reports were created. Please try again.",
        },
        { status: 500 },
      );
    }
  } catch (error) {
    console.error("Error in bulk-duplicate:", error);

    if (error instanceof SyntaxError) {
      return NextResponse.json(
        { error: "Invalid JSON", message: "Failed to parse request body" },
        { status: 400 },
      );
    }

    // RA-786: do not leak error.message to clients
    return fromException(request, error, { stage: "create" });
  }
}
