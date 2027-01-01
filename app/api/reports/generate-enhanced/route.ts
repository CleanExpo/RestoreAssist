import { refuseUnavailableClaimWriter } from "@/lib/claims/writer-guard";
import { claimProfileById, generateReportNumber } from "@/lib/claims/claim-profiles";
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { ownRecords } from "@/lib/auth/own-records";
import { applyRateLimit } from "@/lib/rate-limiter";
import { withIdempotency } from "@/lib/idempotency";
import {
  generateEnhancedReport,
  resolveEnhancedReportStateInfo,
  type GenerateEnhancedInput,
} from "@/lib/services/ai/generate-enhanced-report";
import { apiError, fromException } from "@/lib/api-errors";
import {
  resolveWorkspaceAiKey,
  NoWorkspaceKeyError,
} from "@/lib/ai/resolve-workspace-ai-key";
import { REPORT_AI_KEY_REQUIRED_BODY } from "@/lib/signup-pricing-honesty";
import { aiDraftResetOnGenerate } from "@/lib/reports/ai-ownership";
import type { ReportCharge } from "@/lib/report-limits";
import type { WorkspaceAiKeySource } from "@/lib/ai/resolve-workspace-ai-key";
import { recordFirstReportSaved } from "@/lib/analytics/first-report-saved";
import { hasActiveSubscription } from "@/lib/billing/subscription-gate";
import { requirePaidBasePlan } from "@/lib/billing/paid-base-plan";

// Helper functions for standards retrieval query building
function determineReportType(notes: string): string {
  const lower = notes.toLowerCase();
  if (
    lower.includes("mould") ||
    lower.includes("mold") ||
    lower.includes("remediation")
  )
    return "mould";
  if (lower.includes("fire") || lower.includes("smoke")) return "fire";
  return "water";
}
function extractKeywords(notes: string): string[] {
  return (
    notes
      .toLowerCase()
      .match(/\b\w{5,}\b/g)
      ?.slice(0, 20) ?? []
  );
}
function extractMaterials(notes: string): string[] {
  const materials = [
    "timber",
    "concrete",
    "carpet",
    "plasterboard",
    "drywall",
    "vinyl",
    "tile",
    "insulation",
    "fibrous cement",
  ];
  return materials.filter((m) => notes.toLowerCase().includes(m));
}

export async function POST(request: NextRequest) {
  const session = await getServerSession(authOptions);

  if (!session?.user?.id) {
    return apiError(request, {
      code: "UNAUTHORIZED",
      message: "Unauthorized",
      status: 401,
    });
  }
  const userId = session.user.id;

  const rateLimited = await applyRateLimit(request, {
    maxRequests: 10,
    prefix: "gen-enhanced",
    key: userId,
    failClosedOnUpstashError: true,
  });
  if (rateLimited) return rateLimited;

  // RA-1266: enhanced AI report generation — credits-deducting and
  // expensive Anthropic call. Retry without idempotency double-bills.
  return withIdempotency(request, userId, async (rawBody) => {
    try {
      let body: any;
      try {
        body = rawBody ? JSON.parse(rawBody) : {};
      } catch {
        return apiError(request, {
          code: "VALIDATION",
          message: "Invalid JSON body",
          status: 400,
        });
      }
      const {
        reportId: rawReportId,
        technicianNotes,
        dateOfAttendance,
        clientContacted,
        clientName,
        propertyAddress,
        clientEmail,
        clientPhone,
        photos,
        conversationHistory,
      } = body;

      // RA-8899 spec §27.2: validate reportId once, here, and use this one
      // value for the lookup, the claim writer guard, the credit decision,
      // the model call and the save. Absent, null or "" means a new report.
      let reportId: string | undefined;
      if (rawReportId !== undefined && rawReportId !== null && rawReportId !== "") {
        if (typeof rawReportId !== "string" || !rawReportId.trim()) {
          return apiError(request, {
            code: "VALIDATION",
            message: "reportId must be a report id",
            status: 400,
          });
        }
        reportId = rawReportId.trim();
      }

      if (!technicianNotes || !technicianNotes.trim()) {
        return apiError(request, {
          code: "VALIDATION",
          message: "Technician notes are required",
          status: 400,
        });
      }

      // Check credits and get user info (including technician name)
      const user = await prisma.user.findUnique({
        where: { id: userId },
        select: {
          name: true,
          email: true,
          subscriptionStatus: true,
          creditsRemaining: true,
          totalCreditsUsed: true,
          organization: { select: { country: true } },
        },
      });

      if (!user) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "User not found",
          status: 404,
        });
      }

      // Subscription gate — applies unconditionally, even when a reportId is supplied for update.
      // CANCELED/PAST_DUE users must not run AI generation (incurs real API cost).
      if (!(await hasActiveSubscription(userId))) {
        return NextResponse.json(
          {
            error: "Active subscription required to generate reports",
            upgradeRequired: true,
          },
          { status: 402 },
        );
      }

      const paidGate = await requirePaidBasePlan(request, userId);
      if (paidGate) return paidGate;

      // RA-1298: pre-check credits BEFORE the Anthropic call so a zero-credit
      // user does not burn tokens we have to eat. Actual atomic deduct happens
      // AFTER prisma.report.create succeeds, so a post-AI DB failure does not
      // waste the user's credit either.
      if (!reportId) {
        const { canCreateReport } = await import("@/lib/report-limits");
        const canCreate = await canCreateReport(userId);
        if (!canCreate.allowed) {
          return NextResponse.json(
            {
              error: canCreate.reason || "No credits remaining",
              upgradeRequired: true,
            },
            { status: 402 },
          );
        }
      }

      // RA-6932 (P0) — resolve the calling workspace's own BYOK Anthropic key.
      // Never falls through to the platform ANTHROPIC_API_KEY — a workspace
      // without a configured key gets a hard 402 PAYMENT_REQUIRED.
      let anthropicApiKey: string;
      let aiKeySource: WorkspaceAiKeySource;
      try {
        const resolved = await resolveWorkspaceAiKey(userId, "ANTHROPIC");
        anthropicApiKey = resolved.apiKey;
        aiKeySource = resolved.source;
      } catch (error) {
        if (error instanceof NoWorkspaceKeyError) {
          return apiError(request, {
            code: "PAYMENT_REQUIRED",
            message: REPORT_AI_KEY_REQUIRED_BODY,
            status: 402,
          });
        }
        throw error;
      }

      // RA-7599: a New Zealand job must not inherit the Australia-locked
      // prompt. Load recorded country/postcode when we have a report id.
      let storedPostcode: string | null = null;
      let storedAddress: string | null = null;
      let inspectionCountry: string | null = null;
      let inspectionPostcode: string | null = null;
      // R10: a job's shell report still owes its first-report charge.
      let existingChargePending = false;
      if (reportId) {
        const existingReport = await prisma.report.findUnique({
          where: { id: reportId, ...(await ownRecords(userId)) },
          select: {
            propertyPostcode: true,
            propertyAddress: true,
            hazardType: true,
            reportChargePending: true,
            inspection: {
              select: {
                propertyCountry: true,
                propertyPostcode: true,
                claimType: true,
              },
            },
          },
        });
        // RA-8899: the enhanced report prompt is water-only. Checked before
        // the model call; credit is deducted only for a new report, which is
        // always water.
        // A supplied reportId that does not exist is a 404 before the model.
        if (!existingReport) {
          return apiError(request, {
            code: "NOT_FOUND",
            message: "Report not found",
            status: 404,
          });
        }
        const claimWriterRefusal = refuseUnavailableClaimWriter(
          request,
          "reports/generate-enhanced",
          {
            hazardType: existingReport.hazardType,
            claimType: existingReport.inspection?.claimType,
          },
        );
        if (claimWriterRefusal) return claimWriterRefusal;
        // Founder rulings R9 and R10 (21/12/2026): a job's shell report is
        // charged when its report is first generated. Refuse before the model
        // call when the account has no report left; the atomic charge is at
        // the save below.
        existingChargePending = existingReport.reportChargePending === true;
        const owed = existingChargePending
          ? await (
              await import("@/lib/report-limits")
            ).deferredReportRefusal(existingChargePending, userId)
          : null;
        if (owed) {
          return NextResponse.json(
            {
              error: owed.reason,
              code: owed.code,
              payRoute: owed.payRoute,
              upgradeRequired: true,
            },
            { status: 402 },
          );
        }
        storedPostcode = existingReport?.propertyPostcode ?? null;
        storedAddress = existingReport?.propertyAddress ?? null;
        inspectionCountry =
          existingReport?.inspection?.propertyCountry ?? null;
        inspectionPostcode =
          existingReport?.inspection?.propertyPostcode ?? null;
      }

      const stateInfo = resolveEnhancedReportStateInfo({
        propertyAddress: propertyAddress || storedAddress,
        propertyPostcode: storedPostcode,
        inspectionCountry,
        inspectionPostcode,
        organisationCountry: user.organization?.country ?? null,
      });

      // STAGE 1: Retrieve relevant standards from Google Drive (IICRC Standards folder)
      // Drive retrieval is AU-weighted. Skip it for NZ / unknown so the model
      // is not fed NCC / QDC / WHS Act 2011 after the prompt itself was cleaned.
      let standardsContext = "";
      if (stateInfo && stateInfo.code !== "NZ") {
        try {
          const { retrieveRelevantStandards, buildStandardsContextPrompt } =
            await import("@/lib/standards-retrieval");

          // Determine report type from technician notes
          const reportType = determineReportType(technicianNotes);

          const retrievalQuery = {
            reportType,
            keywords: extractKeywords(technicianNotes),
            materials: extractMaterials(technicianNotes),
            technicianNotes: technicianNotes.substring(0, 1000),
          };

          // Use the appropriate Anthropic API key to retrieve and analyze standards
          const retrievedStandards = await retrieveRelevantStandards(
            retrievalQuery as any,
            anthropicApiKey,
          );
          standardsContext = buildStandardsContextPrompt(retrievedStandards);
        } catch (error: any) {
          console.error(
            "[Generate Enhanced Report] Error retrieving standards from Google Drive:",
            error.message,
          );
          // Error retrieving standards from Google Drive (continuing without)
        }
      }

      // Get technician name
      const technicianName = user?.name || session.user?.name || "Technician";

      const serviceInput: GenerateEnhancedInput = {
        technicianNotes,
        technicianName,
        dateOfAttendance,
        clientContacted,
        clientName,
        propertyAddress,
        clientEmail,
        clientPhone,
        photos: photos || [],
        conversationHistory: conversationHistory || [],
        standardsContext,
        stateInfo,
      };

      const result = await generateEnhancedReport({
        apiKey: anthropicApiKey,
        input: serviceInput,
      });

      if (!result.ok) {
        console.error("[generate-enhanced]", {
          reportId,
          userId,
          reason: result.reason,
          detail: result.detail,
        });
        const status =
          result.reason === "RATE_LIMITED"
            ? 429
            : result.reason === "MODEL_OVERLOADED"
              ? 503
              : 500;
        const headers: Record<string, string> =
          result.retryAfterMs != null
            ? { "Retry-After": String(Math.ceil(result.retryAfterMs / 1000)) }
            : {};
        return NextResponse.json(
          {
            error:
              result.reason === "RATE_LIMITED" ||
              result.reason === "MODEL_OVERLOADED"
                ? "AI service temporarily unavailable. Please try again."
                : "Failed to generate enhanced report",
          },
          { status, headers },
        );
      }

      const enhancedReport = result.data.enhancedReport;

      // Save or update report
      let savedReport;
      if (reportId) {
        // Update existing report - don't deduct credits, except a job's shell
        // report, whose first-report charge is taken in the same transaction
        // (R10, chargeDeferredReport).
        // RA-6961: scope by userId — an unscoped `where: { id: reportId }`
        // let any authenticated caller overwrite another tenant's report.
        // A foreign/missing id now throws P2025, mapped to 404 by the
        // fromException handler below; a charge rolls back with it.
        const existingWrite = {
          where: { id: reportId, ...(await ownRecords(userId)) },
          data: {
            detailedReport: enhancedReport,
            ...(clientName && { clientName }),
            ...(propertyAddress && { propertyAddress }),
            equipmentUsed: JSON.stringify({
              technicianNotes,
              dateOfAttendance,
              clientContacted,
              technicianName,
              clientEmail,
              clientPhone,
              photos: photos || [],
            }),
            ...aiDraftResetOnGenerate(),
          },
        };
        if (existingChargePending) {
          const { chargeDeferredReport, reportLimitResponseBody } =
            await import("@/lib/report-limits");
          const existingId = reportId;
          try {
            savedReport = await prisma.$transaction(async (tx) => {
              await chargeDeferredReport(existingId, userId, tx);
              return tx.report.update(existingWrite);
            });
          } catch (chargeError) {
            if (
              chargeError instanceof Error &&
              chargeError.message === "INSUFFICIENT_CREDITS"
            ) {
              return NextResponse.json(await reportLimitResponseBody(userId), {
                status: 402,
              });
            }
            throw chargeError;
          }
        } else {
          savedReport = await prisma.report.update(existingWrite);
        }
      } else {
        // RA-6982 — charge BEFORE creating the report. The canCreateReport
        // pre-check above is advisory (and avoids burning AI tokens for an
        // at-cap user); the authoritative atomic charge is here. At-cap, or in
        // the race window past that gate, the atomic deduct throws
        // INSUFFICIENT_CREDITS → 402 and NO report row is created — the previous
        // "create then deduct, swallow the throw" gave a free report. A
        // post-charge create failure is compensated with a single refund.
        const { deductCreditsAndTrackUsage, refundCreditsAndTrackUsage } =
          await import("@/lib/report-limits");
        let charge: ReportCharge;
        try {
          charge = await deductCreditsAndTrackUsage(userId, undefined, {
            aiKeySource,
          });
        } catch (creditError) {
          if (
            creditError instanceof Error &&
            creditError.message === "INSUFFICIENT_CREDITS"
          ) {
            return NextResponse.json(
              {
                error: "No credits remaining. Please subscribe to continue.",
                upgradeRequired: true,
              },
              { status: 402 },
            );
          }
          throw creditError;
        }

        try {
          savedReport = await prisma.report.create({
            data: {
              title: generateReportNumber(claimProfileById("WATER").reportPrefix),
              clientName: clientName || "To be completed",
              propertyAddress: propertyAddress || "To be completed",
              hazardType: claimProfileById("WATER").hazardType,
              insuranceType: "Building and Contents Insurance",
              status: "DRAFT",
              userId: userId,
              detailedReport: enhancedReport,
              equipmentUsed: JSON.stringify({
                technicianNotes,
                dateOfAttendance,
                clientContacted,
                technicianName,
                clientEmail,
                clientPhone,
                photos: photos || [],
              }),
              ...aiDraftResetOnGenerate(),
            },
          });
        } catch (createError) {
          // Charged but the report never persisted — refund the slot
          // (best-effort, never throws) before re-raising.
          await refundCreditsAndTrackUsage(userId, charge);
          throw createError;
        }

        // RA-7622 — first_report_saved (first-time only, AFTER persist). Only
        // on create: regenerating an existing report is not a new report.
        await recordFirstReportSaved(userId, { reportId: savedReport.id });
      }

      return NextResponse.json({
        success: true,
        reportId: savedReport.id,
        enhancedReport,
        message: "Enhanced professional report generated successfully",
      });
    } catch (error: any) {
      return fromException(request, error, { stage: "generate-enhanced" });
    }
  });
}
