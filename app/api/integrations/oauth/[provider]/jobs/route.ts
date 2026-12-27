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
import type { ReportStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { ownRecords } from "@/lib/auth/own-records";
import { selectOAuthIntegration } from "@/lib/services/integrations/select-oauth";
import {
  PROVIDER_CONFIG,
  type IntegrationProvider,
} from "@/lib/integrations/oauth-handler";
import {
  checkIntegrationAccess,
  createSubscriptionRequiredResponse,
} from "@/lib/integrations/subscription-guard";
import {
  INTEGRATION_IMPORT_FAILURE_MESSAGE,
  missingFromSync,
} from "@/lib/integrations/sync-error";
import { apiError, fromException } from "@/lib/api-errors";
import { recordFirstReportSaved } from "@/lib/analytics/first-report-saved";

/** Shown in the report until someone fills it in, as AI drafts do. */
const TO_BE_COMPLETED = "To be completed";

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
    const subscriptionCheck = await checkIntegrationAccess(
      session.user.id,
      (await params).provider,
    );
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
      prisma,
      userId: session.user.id,
      provider,
      requireReady: false,
      workspaceId: subscriptionCheck.foundingTrialWorkspaceId,
    });
    if (!selection.ok && selection.reason !== "NOT_FOUND") {
      return apiError(request, {
        code: "VALIDATION",
        message:
          selection.reason === "AMBIGUOUS"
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
    const subscriptionCheck = await checkIntegrationAccess(
      session.user.id,
      (await params).provider,
    );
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
      prisma,
      userId: session.user.id,
      provider,
      requireReady: false,
      workspaceId: subscriptionCheck.foundingTrialWorkspaceId,
    });
    if (!selection.ok && selection.reason !== "NOT_FOUND") {
      return apiError(request, {
        code: "VALIDATION",
        message:
          selection.reason === "AMBIGUOUS"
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
    errors.push(...missingFromSync(jobIds, externalJobs));

    for (const externalJob of externalJobs) {
      try {
        // Idempotent re-import: if this external job is already linked to a
        // Report that still exists, don't create a duplicate (RA-6968 — a
        // re-POST of the same jobIds previously created a second Report
        // every time).
        if (externalJob.claimId) {
          const existingReport = await prisma.report.findFirst({
            where: {
              id: externalJob.claimId,
              ...(await ownRecords(session.user.id)),
              workspaceId,
            },
            select: { id: true },
          });
          if (existingReport) {
            imported.push(externalJob.externalId);
            continue;
          }
        }

        // Find linked client if exists
        let clientId: string | undefined;
        let clientName: string | undefined;
        if (externalJob.clientExternalId) {
          const linkedClient = await prisma.externalClient.findFirst({
            where: {
              integrationId: integration.id,
              externalId: externalJob.clientExternalId,
            },
          });
          clientName = linkedClient?.name;
          if (linkedClient?.contactId) {
            const scopedClient = await prisma.client.findFirst({
              where: {
                id: linkedClient.contactId,
                ...(await ownRecords(session.user.id)),
                workspaceId,
              },
              select: { id: true },
            });
            if (!scopedClient)
              throw new Error(
                "External client link is outside the integration workspace",
              );
            clientId = scopedClient.id;
          }
        }

        // Create a report for this job
        const report = await prisma.$transaction(async (tx) => {
          const created = await tx.report.create({
            data: {
              userId: session.user.id,
              workspaceId,
              clientId,
              title: externalJob.title,
              description: externalJob.description || "",
              clientName: clientName || TO_BE_COMPLETED,
              propertyAddress: externalJob.address || TO_BE_COMPLETED,
              // The other system does not say what kind of loss this is or who
              // insures it, and a guess would read as fact in the report.
              hazardType: "UNKNOWN",
              insuranceType: "UNKNOWN",
              status: mapExternalStatusToReportStatus(externalJob.status),
            },
            select: { id: true },
          });

          // Only if nobody imported it since we read it: otherwise the whole
          // import of this job is undone, and no second report is left behind.
          const linked = await tx.externalJob.updateMany({
            where: {
              id: externalJob.id,
              claimId: externalJob.claimId ?? null,
              integration: {
                id: integration.id,
                userId: session.user.id,
                workspaceId,
              },
            },
            data: { claimId: created.id },
          });
          if (linked.count !== 1) {
            throw new Error("External job was imported by another request");
          }
          return created;
        });
        firstCreatedReportId ??= report.id;

        imported.push(externalJob.externalId);
      } catch (err) {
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
          (failed > 0 ? `; ${failed} could not be imported` : ""),
      },
      { status: nothingImported ? 422 : 200 },
    );
  } catch (error) {
    return fromException(request, error, { stage: "integration-jobs-import" });
  }
}

function mapExternalStatusToReportStatus(
  externalStatus: string | null,
): ReportStatus {
  if (!externalStatus) return "DRAFT";

  const statusMap: Record<string, ReportStatus> = {
    QUOTE: "DRAFT",
    DRAFT: "DRAFT",
    PENDING: "DRAFT",
    SCHEDULED: "PENDING",
    IN_PROGRESS: "PENDING",
    ACTIVE: "PENDING",
    // The job is finished in the other system, but its report is not: the kind
    // of loss and the insurer are still to be filled in here.
    COMPLETED: "PENDING",
    PAID: "PENDING",
    INVOICED: "PENDING",
    CANCELLED: "DRAFT",
  };

  return statusMap[externalStatus.toUpperCase()] || "DRAFT";
}
