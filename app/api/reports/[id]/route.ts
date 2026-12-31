import {
  reportHoldsNoSignedFormWhere,
  reportsHoldingSignedForms,
  SIGNED_FORM_CASCADE_REFUSAL,
} from "@/lib/authority-forms/signed-record-guard";
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { sanitizeString } from "@/lib/sanitize";
import { parseDate } from "@/lib/parse-date";
import { apiError, fromException } from "@/lib/api-errors";
import { resolveReportFinancialReach } from "@/lib/auth/assert-tenancy";
import { ownRecords } from "@/lib/auth/own-records";
import {
  currentReportEquipment,
  withCurrentEquipment,
} from "@/lib/reports/report-equipment-response";
import {
  enhancedReportJurisdiction,
  resolveEnhancedReportStateInfo,
} from "@/lib/services/ai/generate-enhanced-report";
import {
  isPaidReportDepth,
  requirePaidBasePlan,
} from "@/lib/billing/paid-base-plan";
import { canSeeMoney, keepHiddenMoney, moneySafe, withoutMoneyWrites } from "@/lib/auth/redact-money";
import { claimTypeChangeRefusal } from "@/lib/claims/claim-profiles";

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

    const { id } = await params;

    // RA-7769 / D-023: the detail carries costEstimationData, so it follows the
    // financial reach: the organisation widening stops at MANAGER. Writes
    // (PUT/DELETE below) stay creator-scoped.
    const reach = await resolveReportFinancialReach(session);
    if (!reach.ok) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: reach.reason,
        status: reach.status,
      });
    }

    const report = await prisma.report.findFirst({
      where: { AND: [{ id }, reach.data] },
      include: {
        user: {
          select: {
            name: true,
            email: true,
            // RA-7625: generation's jurisdiction input (RA-7599).
            organization: { select: { country: true } },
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
        inspection: {
          // RA-7625: country and postcode feed lawJurisdiction below.
          select: {
            id: true,
            propertyCountry: true,
            propertyPostcode: true,
            // RA-8282: the PDF button names the standard for this claim type.
            claimType: true,
            client: { select: { email: true } },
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

    // The full version history can hold invalidated draft snapshots. It is
    // available only through the creator-scoped version-history route, not
    // through this organisation-readable report detail response.
    const { versionHistory: _internalVersionHistory, ...publicReport } = report;

    // Parse JSON fields back to objects for frontend use
    const parsedReport = {
      ...publicReport,
      psychrometricReadings: report.psychrometricReadings
        ? JSON.parse(report.psychrometricReadings)
        : null,
      moistureReadings: report.moistureReadings
        ? JSON.parse(report.moistureReadings)
        : null,
      propertyCover: report.propertyCover
        ? JSON.parse(report.propertyCover)
        : null,
      contentsCover: report.contentsCover
        ? JSON.parse(report.contentsCover)
        : null,
      liabilityCover: report.liabilityCover
        ? JSON.parse(report.liabilityCover)
        : null,
      businessInterruption: report.businessInterruption
        ? JSON.parse(report.businessInterruption)
        : null,
      additionalCover: report.additionalCover
        ? JSON.parse(report.additionalCover)
        : null,
      // Phase 3 & 4: Parse analysis and tier responses
      technicianReportAnalysis: report.technicianReportAnalysis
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
      // Phase 6 & 7: Parse scope and cost data
      scopeOfWorksData: report.scopeOfWorksData
        ? JSON.parse(report.scopeOfWorksData)
        : null,
      costEstimationData: report.costEstimationData
        ? JSON.parse(report.costEstimationData)
        : null,
      // Equipment Tools: Parse psychrometric and equipment data
      psychrometricAssessment: report.psychrometricAssessment
        ? JSON.parse(report.psychrometricAssessment)
        : null,
      scopeAreas: report.scopeAreas ? JSON.parse(report.scopeAreas) : null,
      // RA-8281 B1 round 13: the stored lines priced NOW, never the cached
      // rate or the cached report.equipmentCostTotal (both overridden here).
      ...(await currentReportEquipment(report)),
    };

    // RA-7625: the law the report screens name, resolved with the same
    // function and inputs report generation uses, so an NZ organisation is
    // not hidden by an inspection's schema-default "AU".
    const lawJurisdiction = enhancedReportJurisdiction(
      resolveEnhancedReportStateInfo({
        propertyAddress: report.propertyAddress,
        propertyPostcode: report.propertyPostcode,
        inspectionCountry: report.inspection?.propertyCountry ?? null,
        inspectionPostcode: report.inspection?.propertyPostcode ?? null,
        organisationCountry: report.user?.organization?.country ?? null,
      }),
    );

    // RA-8494: the report's cost fields go only to a caller who may see money.
    return NextResponse.json(
      await moneySafe(session, { ...parsedReport, lawJurisdiction }),
    );
  } catch (error) {
    return fromException(request, error, { stage: "get" });
  }
}

/** The customer an edit page showed. null when it did not say. */
function readShownCustomer(
  value: unknown,
): { clientId: string | null; clientName: string | null } | null {
  if (!value || typeof value !== "object") return null;
  const { clientId, clientName } = value as Record<string, unknown>;
  return {
    clientId: typeof clientId === "string" ? clientId : null,
    clientName: typeof clientName === "string" ? clientName : null,
  };
}

const customerMovedRefusal = (request: NextRequest) =>
  apiError(request, {
    code: "CONFLICT",
    message:
      "The customer on this report has changed since you opened it. Reload the page, then make your change again",
    status: 409,
    stage: "customer-moved",
  });

export async function PUT(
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
    const mayPrice = await canSeeMoney(session);

    const { id } = await params;
    // RA-8494: a technician reads money fields as null; echoing the report
    // back must never overwrite a stored price or priced document.
    const sent = await request.json();
    const body = mayPrice ? sent : withoutMoneyWrites(sent);

    // RA-8494 (verdict round 3): a JSON column built from a nested body value.
    // A technician was shown it with prices withheld, so their copy keeps the
    // stored money at every depth; a stored value that does not parse (and so
    // was withheld whole) is never replaced by them.
    const jsonColumn = (sentValue: unknown, storedText: string | null): string | null => {
      if (mayPrice) return JSON.stringify(sentValue);
      if (storedText == null) return JSON.stringify(keepHiddenMoney(sentValue, null));
      try {
        return JSON.stringify(keepHiddenMoney(sentValue, JSON.parse(storedText)));
      } catch {
        return storedText;
      }
    };

    // RA-1300 — reject malformed user-supplied dates up-front (400) instead
    // of persisting an Invalid Date silently. Only fail when the CALLER
    // supplied the key but the value didn't parse.
    let inspectionDateParsed: Date | null = null;
    let completionDateParsed: Date | null = null;
    if (body.inspectionDate !== undefined && body.inspectionDate !== null) {
      inspectionDateParsed = parseDate(body.inspectionDate);
      if (inspectionDateParsed === null) {
        return NextResponse.json(
          {
            error:
              "inspectionDate is not a valid date (expected ISO-8601 or similar)",
            field: "inspectionDate",
          },
          { status: 400 },
        );
      }
    }
    if (body.completionDate !== undefined && body.completionDate !== null) {
      completionDateParsed = parseDate(body.completionDate);
      if (completionDateParsed === null) {
        return NextResponse.json(
          {
            error:
              "completionDate is not a valid date (expected ISO-8601 or similar)",
            field: "completionDate",
          },
          { status: 400 },
        );
      }
    }

    // ── Allowlist validation on the most dangerous scalar fields ─────────────
    const VALID_WATER_CATEGORIES = [
      "Category 1",
      "Category 2",
      "Category 3",
      null,
      undefined,
    ];
    const VALID_WATER_CLASSES = [
      "Class 1",
      "Class 2",
      "Class 3",
      "Class 4",
      null,
      undefined,
    ];
    const VALID_DEPTH_LEVELS = [
      "Basic",
      "Enhanced",
      "Optimised",
      null,
      undefined,
    ];

    if (
      body.waterCategory !== undefined &&
      !VALID_WATER_CATEGORIES.includes(body.waterCategory)
    ) {
      return apiError(request, {
        code: "VALIDATION",
        message: `Invalid waterCategory`,
        status: 400,
      });
    }
    if (
      body.waterClass !== undefined &&
      !VALID_WATER_CLASSES.includes(body.waterClass)
    ) {
      return apiError(request, {
        code: "VALIDATION",
        message: `Invalid waterClass`,
        status: 400,
      });
    }
    if (
      body.reportDepthLevel !== undefined &&
      !VALID_DEPTH_LEVELS.includes(body.reportDepthLevel)
    ) {
      return apiError(request, {
        code: "VALIDATION",
        message: `Invalid reportDepthLevel`,
        status: 400,
      });
    }
    if (
      body.reportDepthLevel !== undefined &&
      isPaidReportDepth(body.reportDepthLevel as string)
    ) {
      const paidGate = await requirePaidBasePlan(request, session.user.id);
      if (paidGate) return paidGate;
    }
    if (body.totalCost !== undefined && body.totalCost !== null) {
      const tc = Number(body.totalCost);
      if (!isFinite(tc) || tc < 0 || tc > 100_000_000) {
        return apiError(request, {
          code: "VALIDATION",
          message:
            "totalCost must be a non-negative finite number up to 100,000,000",
          status: 400,
        });
      }
    }
    if (body.dryingPlan?.targetHumidity !== undefined) {
      const h = Number(body.dryingPlan.targetHumidity);
      if (!isFinite(h) || h < 0 || h > 100) {
        return apiError(request, {
          code: "VALIDATION",
          message: "targetHumidity must be between 0 and 100",
          status: 400,
        });
      }
    }
    if (body.dryingPlan?.targetTemperature !== undefined) {
      const t = Number(body.dryingPlan.targetTemperature);
      if (!isFinite(t) || t < -20 || t > 100) {
        return apiError(request, {
          code: "VALIDATION",
          message: "targetTemperature must be between -20 and 100",
          status: 400,
        });
      }
    }

    // Check if report exists and belongs to user
    const existingReport = await prisma.report.findFirst({
      where: {
        id: id,
        ...(await ownRecords(session.user.id)),
      },
    });

    if (!existingReport) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Report not found",
        status: 404,
      });
    }

    // RA-8899 PR2: the claim type is fixed once the job is saved; hazardType
    // is never written here.
    const claimTypeRefusal = claimTypeChangeRefusal(
      existingReport.hazardType,
      body.hazardType,
    );
    if (claimTypeRefusal) {
      return apiError(request, {
        code: "CONFLICT",
        message: claimTypeRefusal,
        status: 409,
        stage: "claim-type-fixed",
        fields: { hazardType: "fixed once the job is saved" },
      });
    }

    // Sanitise free-text fields — consistent with POST handler (create path)
    const sanitisedTitle =
      body.title !== undefined ? sanitizeString(body.title, 500) : undefined;
    const sanitisedClientName =
      body.clientName !== undefined
        ? sanitizeString(body.clientName, 300)
        : undefined;
    const sanitisedPropertyAddress =
      body.propertyAddress !== undefined
        ? sanitizeString(body.propertyAddress, 500)
        : undefined;
    const sanitisedInsuranceType =
      body.insuranceType !== undefined
        ? sanitizeString(body.insuranceType, 200)
        : undefined;
    const sanitisedDescription =
      body.description !== undefined
        ? sanitizeString(body.description, 5000)
        : undefined;

    // The customer on it as the page showed them. A sync or an import may have
    // given it a client since, and a name from before would split the two.
    const shown = readShownCustomer(body.customerShown);
    const nameChanges =
      sanitisedClientName !== undefined && sanitisedClientName !== existingReport.clientName;
    const customerMoved = shown
      ? shown.clientId !== existingReport.clientId || shown.clientName !== existingReport.clientName
      : nameChanges && existingReport.clientId !== null;
    if (sanitisedClientName !== undefined && customerMoved) {
      return customerMovedRefusal(request);
    }

    // Update the report with the same field mapping as POST
    const updatedReport = await prisma.report.update({
      where: {
        id,
        ...(await ownRecords(session.user.id)),
        // Still so as it is written.
        ...(nameChanges
          ? { clientId: existingReport.clientId, clientName: existingReport.clientName }
          : {}),
      },
      data: {
        // Basic fields (sanitised)
        title: sanitisedTitle,
        clientName: nameChanges ? sanitisedClientName : undefined,
        propertyAddress: sanitisedPropertyAddress,
        insuranceType: sanitisedInsuranceType,

        // IICRC Assessment fields
        // RA-1300 — validated parse above.
        inspectionDate: inspectionDateParsed ?? existingReport.inspectionDate,
        waterCategory: body.waterCategory,
        waterClass: body.waterClass,
        sourceOfWater: body.sourceOfWater,
        affectedArea: body.affectedArea,
        safetyHazards: body.safetyHazards,

        // Damage assessment fields
        structuralDamage: body.structuralDamage,
        contentsDamage: body.contentsDamage,
        hvacAffected: body.hvacAffected,
        electricalHazards: body.electricalHazards,
        microbialGrowth: body.microbialGrowth,

        // Equipment and drying fields
        targetHumidity: body.dryingPlan?.targetHumidity,
        targetTemperature: body.dryingPlan?.targetTemperature,
        estimatedDryingTime: body.dryingPlan?.estimatedDryingTime,
        equipmentPlacement: body.equipmentSizing?.equipmentPlacement,

        // Monitoring data (stored as JSON strings)
        psychrometricReadings: body.monitoringData?.psychrometricReadings
          ? jsonColumn(body.monitoringData.psychrometricReadings, existingReport.psychrometricReadings)
          : existingReport.psychrometricReadings,
        moistureReadings: body.monitoringData?.moistureReadings
          ? jsonColumn(body.monitoringData.moistureReadings, existingReport.moistureReadings)
          : existingReport.moistureReadings,

        // Remediation data (stored as JSON strings)
        safetyPlan: body.remediationData?.safetyPlan,
        containmentSetup: body.remediationData?.containmentSetup,
        decontaminationProcedures:
          body.remediationData?.decontaminationProcedures,
        postRemediationVerification:
          body.remediationData?.postRemediationVerification,

        // Insurance data (stored as JSON strings)
        propertyCover: body.insuranceData?.propertyCover
          ? jsonColumn(body.insuranceData.propertyCover, existingReport.propertyCover)
          : existingReport.propertyCover,
        contentsCover: body.insuranceData?.contentsCover
          ? jsonColumn(body.insuranceData.contentsCover, existingReport.contentsCover)
          : existingReport.contentsCover,
        liabilityCover: body.insuranceData?.liabilityCover
          ? jsonColumn(body.insuranceData.liabilityCover, existingReport.liabilityCover)
          : existingReport.liabilityCover,
        businessInterruption: body.insuranceData?.businessInterruption
          ? jsonColumn(body.insuranceData.businessInterruption, existingReport.businessInterruption)
          : existingReport.businessInterruption,
        additionalCover: body.insuranceData?.additionalCover
          ? jsonColumn(body.insuranceData.additionalCover, existingReport.additionalCover)
          : existingReport.additionalCover,

        // Optional fields
        // RA-1300 — validated parse above; falls back to existing value when not supplied.
        completionDate: completionDateParsed ?? existingReport.completionDate,
        // RA-8494: a technician's save never writes money; their copy of the
        // report was served without it.
        totalCost: mayPrice ? body.totalCost : undefined,
        description: sanitisedDescription,

        // Phase 6 & 7: Scope of Works and Cost Estimation documents
        scopeOfWorksDocument:
          body.scopeOfWorksDocument !== undefined
            ? body.scopeOfWorksDocument
            : existingReport.scopeOfWorksDocument,
        costEstimationDocument:
          mayPrice && body.costEstimationDocument !== undefined
            ? body.costEstimationDocument
            : existingReport.costEstimationDocument,

        // Detailed Report (inspection report)
        detailedReport:
          body.detailedReport !== undefined
            ? body.detailedReport
            : existingReport.detailedReport,

        // Human rewrite after AI draft — enables ownership acknowledgement
        ...(body.detailedReport !== undefined
          ? {
              aiDraftHumanEditedAt: new Date(),
              lastEditedAt: new Date(),
              lastEditedBy: session.user.id,
              // Editing after ack keeps ownership; regenerating AI clears it.
            }
          : {}),

        // Report Depth Level
        reportDepthLevel:
          body.reportDepthLevel !== undefined
            ? body.reportDepthLevel
            : existingReport.reportDepthLevel,
      },
      include: {
        user: {
          select: {
            name: true,
            email: true,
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
      },
    }).catch((error: unknown) => {
      if (nameChanges && (error as { code?: string }).code === "P2025") return null;
      throw error;
    });
    if (!updatedReport) return customerMovedRefusal(request);

    // RA-8281 B1 round 13: a saved row answers with its equipment priced now,
    // never the cached rate or the cached equipmentCostTotal.
    return NextResponse.json(
      await moneySafe(session, await withCurrentEquipment(updatedReport)),
    );
  } catch (error) {
    return fromException(request, error, { stage: "update" });
  }
}

export async function DELETE(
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

    const { id } = await params;

    // Check if report exists and belongs to user
    const existingReport = await prisma.report.findFirst({
      where: {
        id: id,
        ...(await ownRecords(session.user.id)),
      },
    });

    if (!existingReport) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Report not found",
        status: 404,
      });
    }

    // RA-8526: deleting a report cascades into its authority forms and their
    // signatures. A report that holds a signed form is refused here, and the
    // same rule sits in the delete itself, so a signature that lands after
    // this read still blocks it.
    const held = await reportsHoldingSignedForms(prisma, {
      id,
      userId: session.user.id,
    });
    if (held.length > 0) {
      return apiError(request, {
        code: "CONFLICT",
        message: SIGNED_FORM_CASCADE_REFUSAL,
        status: 409,
      });
    }

    const deleted = await prisma.report.deleteMany({
      where: { id, ...(await ownRecords(session.user.id)), ...reportHoldsNoSignedFormWhere() },
    });
    if (deleted.count === 0) {
      return apiError(request, {
        code: "CONFLICT",
        message: SIGNED_FORM_CASCADE_REFUSAL,
        status: 409,
      });
    }

    return NextResponse.json({ message: "Report deleted successfully" });
  } catch (error) {
    return fromException(request, error, { stage: "delete" });
  }
}
