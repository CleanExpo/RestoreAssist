/**
 * External Jobs Route
 * GET /api/integrations/oauth/[provider]/jobs - List synced jobs
 * POST /api/integrations/oauth/[provider]/jobs - Import selected jobs as claims
 *
 * REQUIRES: Active paid subscription
 */

import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { selectOAuthIntegration } from "@/lib/services/integrations/select-oauth";
import {
  PROVIDER_CONFIG,
  type IntegrationProvider,
} from "@/lib/integrations/oauth-handler";
import {
  checkIntegrationAccess,
  createSubscriptionRequiredResponse,
} from "@/lib/integrations/subscription-guard";
import { INTEGRATION_IMPORT_FAILURE_MESSAGE } from "@/lib/integrations/sync-error";
import { apiError, fromException } from "@/lib/api-errors";
import { recordFirstReportSaved } from "@/lib/analytics/first-report-saved";
import {
  deductCreditsAndTrackUsage,
  refundCreditsAndTrackUsage,
  reportLimitRefusalFor,
  type ReportCharge,
} from "@/lib/report-limits";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ provider: string }> },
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

    // Check subscription status - external integrations require paid subscription
    const subscriptionCheck = await checkIntegrationAccess(session.user.id, (await params).provider);
    if (!subscriptionCheck.isAllowed) {
      return NextResponse.json(
        createSubscriptionRequiredResponse(subscriptionCheck),
        { status: 403 },
      );
    }

    const { provider: providerParam } = await params;
    const provider = providerParam.toUpperCase() as IntegrationProvider;

    // Validate provider
    if (!PROVIDER_CONFIG[provider]) {
      return apiError(request, {
        code: "VALIDATION",
        message: `Invalid provider: ${providerParam}`,
        status: 400,
      });
    }

    // Find integration
    const selection = await selectOAuthIntegration({
      prisma, userId: session.user.id, provider, requireReady: false,
      workspaceId: subscriptionCheck.foundingTrialWorkspaceId,
    });
    if (!selection.ok && selection.reason !== "NOT_FOUND") {
      return apiError(request, {
        code: "VALIDATION",
        message: selection.reason === "AMBIGUOUS"
          ? "Multiple connections require an explicit workspace selection."
          : selection.reason === "NOT_READY"
            ? "This connection needs valid credentials and an authorised organisation before syncing."
            : "This provider is not supported by the OAuth integration route.",
        status: selection.reason === "INVALID_PROVIDER" ? 400 : 409,
      });
    }
    const integration = selection.ok ? selection.data : null;

    if (!integration) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Integration not found",
        status: 404,
      });
    }
    // Get synced jobs
    const { searchParams } = new URL(request.url);
    const page = parseInt(searchParams.get("page") || "1");
    const limit = Math.min(parseInt(searchParams.get("limit") || "50"), 100);
    const search = searchParams.get("search") || "";
    const status = searchParams.get("status") || "";

    const where = {
      integrationId: integration.id,
      ...(search
        ? {
            OR: [
              { title: { contains: search, mode: "insensitive" as const } },
              { address: { contains: search, mode: "insensitive" as const } },
              {
                description: { contains: search, mode: "insensitive" as const },
              },
            ],
          }
        : {}),
      ...(status ? { status } : {}),
    };

    const [jobs, total] = await Promise.all([
      prisma.externalJob.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: { lastSyncedAt: "desc" },
      }),
      prisma.externalJob.count({ where }),
    ]);

    return NextResponse.json({
      jobs,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    return fromException(request, error, { stage: "integration-jobs-list" });
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ provider: string }> },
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

    // Check subscription status - external integrations require paid subscription
    const subscriptionCheck = await checkIntegrationAccess(session.user.id, (await params).provider);
    if (!subscriptionCheck.isAllowed) {
      return NextResponse.json(
        createSubscriptionRequiredResponse(subscriptionCheck),
        { status: 403 },
      );
    }

    const { provider: providerParam } = await params;
    const provider = providerParam.toUpperCase() as IntegrationProvider;

    // Validate provider
    if (!PROVIDER_CONFIG[provider]) {
      return apiError(request, {
        code: "VALIDATION",
        message: `Invalid provider: ${providerParam}`,
        status: 400,
      });
    }

    // Find integration
    const selection = await selectOAuthIntegration({
      prisma, userId: session.user.id, provider, requireReady: false,
      workspaceId: subscriptionCheck.foundingTrialWorkspaceId,
    });
    if (!selection.ok && selection.reason !== "NOT_FOUND") {
      return apiError(request, {
        code: "VALIDATION",
        message: selection.reason === "AMBIGUOUS"
          ? "Multiple connections require an explicit workspace selection."
          : selection.reason === "NOT_READY"
            ? "This connection needs valid credentials and an authorised organisation before syncing."
            : "This provider is not supported by the OAuth integration route.",
        status: selection.reason === "INVALID_PROVIDER" ? 400 : 409,
      });
    }
    const integration = selection.ok ? selection.data : null;

    if (!integration) {
      return apiError(request, {
        code: "NOT_FOUND",
        message: "Integration not found",
        status: 404,
      });
    }

    const workspaceId = integration.workspaceId ?? null;
    const body = await request.json();
    const { jobIds } = body;

    if (!jobIds || !Array.isArray(jobIds) || jobIds.length === 0) {
      return apiError(request, {
        code: "VALIDATION",
        message: "jobIds array is required",
        status: 400,
      });
    }

    if (jobIds.length > 100) {
      return apiError(request, {
        code: "VALIDATION",
        message: "jobIds is limited to 100 entries per request",
        status: 400,
      });
    }

    // Get external jobs
    const externalJobs = await prisma.externalJob.findMany({
      where: {
        integrationId: integration.id,
        externalId: { in: jobIds },
      },
      take: jobIds.length,
    });

    // Import to reports/claims
    const imported: string[] = [];
    const errors: Array<{ id: string; error: string }> = [];
    let firstCreatedReportId: string | null = null;
    let limitReached: Awaited<ReturnType<typeof reportLimitRefusalFor>> | null =
      null;

    for (const [index, externalJob] of externalJobs.entries()) {
      // Founder rulings R6 and R9 (21/12/2026): each imported report counts,
      // against the trial's report limit or the paid plan's monthly allowance.
      let charge: ReportCharge | null = null;
      let reportCreated = false;
      try {
        // Idempotent re-import: if this external job is already linked to a
        // Report that still exists, don't create a duplicate (RA-6968 — a
        // re-POST of the same jobIds previously created a second Report
        // every time).
        if (externalJob.claimId) {
          const existingReport = await prisma.report.findFirst({
            where: { id: externalJob.claimId, userId: session.user.id, workspaceId },
            select: { id: true },
          });
          if (existingReport) {
            imported.push(externalJob.externalId);
            continue;
          }
        }

        // Find linked client if exists
        let clientId: string | undefined;
        if (externalJob.clientExternalId) {
          const linkedClient = await prisma.externalClient.findFirst({
            where: {
              integrationId: integration.id,
              externalId: externalJob.clientExternalId,
            },
          });
          if (linkedClient?.contactId) {
            const scopedClient = await prisma.client.findFirst({
              where: { id: linkedClient.contactId, userId: session.user.id, workspaceId },
              select: { id: true },
            });
            if (!scopedClient) throw new Error("External client link is outside the integration workspace");
            clientId = scopedClient.id;
          }
        }

        // Create a report for this job
        charge = await deductCreditsAndTrackUsage(session.user.id);
        const report = await prisma.report.create({
          data: {
            userId: session.user.id,
            workspaceId,
            clientId,
            title: externalJob.title,
            description: externalJob.description || "",
            address: externalJob.address || "",
            status: mapExternalStatusToReportStatus(externalJob.status) as any,
            jobType: "WATER_DAMAGE", // Default - can be updated
          } as any,
        });
        reportCreated = true;
        firstCreatedReportId ??= report.id;

        // Link external job to the report
        await prisma.externalJob.update({
          where: {
            id: externalJob.id,
            integration: { id: integration.id, userId: session.user.id, workspaceId },
          },
          data: { claimId: report.id },
        });

        imported.push(externalJob.externalId);
      } catch (err) {
        if (charge && !reportCreated) {
          await refundCreditsAndTrackUsage(session.user.id, charge);
        }
        if (err instanceof Error && err.message === "INSUFFICIENT_CREDITS") {
          // The report limit is reached (R6 trial, R9 paid): stop, and list
          // this job and every one after it as not imported, with the reason.
          limitReached = await reportLimitRefusalFor(session.user.id);
          for (const notImported of externalJobs.slice(index)) {
            errors.push({ id: notImported.externalId, error: limitReached.reason });
          }
          break;
        }
        console.error("External job import error:", err);
        errors.push({
          id: externalJob.externalId,
          error: INTEGRATION_IMPORT_FAILURE_MESSAGE,
        });
      }
    }

    // RA-7622 — first_report_saved (first-time only, AFTER persist). Once per
    // request, and only if a report was actually created: re-linked jobs
    // create nothing, and a per-job emit could double-fire because `track`
    // is fire-and-forget.
    if (firstCreatedReportId) {
      await recordFirstReportSaved(session.user.id, {
        reportId: firstCreatedReportId,
      });
    }

    // RA-7663 — say what actually happened. Nothing imported and at least one
    // failure is a failed import, not a success with imported: 0; a 422 also
    // keeps callers that only check `res.ok` from reporting it as a success.
    const failed = errors.length;
    const nothingImported = imported.length === 0 && failed > 0;
    return NextResponse.json(
      {
        success: !nothingImported,
        imported: imported.length,
        failed,
        errors,
        message:
          `Imported ${imported.length} jobs as reports from ${PROVIDER_CONFIG[provider].name}` +
          (failed > 0 ? `; ${failed} could not be imported` : "") +
          (limitReached ? `. ${limitReached.reason}` : ""),
        // R9: at the report limit the caller gets the reason, a code and the
        // upgrade / top-up path, never a silently shortened import.
        ...(limitReached
          ? {
              upgradeRequired: true,
              limitReached: {
                code: limitReached.code,
                reason: limitReached.reason,
                payRoute: limitReached.payRoute,
              },
            }
          : {}),
      },
      {
        status:
          nothingImported && limitReached ? 402 : nothingImported ? 422 : 200,
      },
    );
  } catch (error) {
    return fromException(request, error, { stage: "integration-jobs-import" });
  }
}

function mapExternalStatusToReportStatus(
  externalStatus: string | null,
): string {
  if (!externalStatus) return "DRAFT";

  const statusMap: Record<string, string> = {
    QUOTE: "DRAFT",
    DRAFT: "DRAFT",
    PENDING: "DRAFT",
    SCHEDULED: "ACTIVE",
    IN_PROGRESS: "ACTIVE",
    ACTIVE: "ACTIVE",
    COMPLETED: "COMPLETED",
    CANCELLED: "DRAFT",
    PAID: "COMPLETED",
    INVOICED: "COMPLETED",
  };

  return statusMap[externalStatus.toUpperCase()] || "DRAFT";
}
