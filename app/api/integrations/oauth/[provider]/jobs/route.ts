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
import type { Prisma, ReportStatus } from "@prisma/client";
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
import { offeredJobType } from "@/lib/claims/claim-profiles";
import { TO_BE_COMPLETED, linkLateClient } from "@/lib/clients/link-late-client";
import {
  holdReportsOfSyncedClient,
  holdSyncedClient,
} from "@/lib/clients/keep-client-details";
import { unimportedPage } from "@/lib/integrations/unimported";
import { saveFirstReportEvent } from "@/lib/analytics/first-report-saved";
import { mirrorToPostHog } from "@/lib/analytics/track";

/** Undoes this import: another request imported the job first. */
class ImportedByAnotherRequestError extends Error {}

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

    if (searchParams.get("unimported") === "1") {
      const { ids, total, hasMore } = await unimportedPage("jobs", integration.id, {
        after: searchParams.get("after"),
        take: limit,
      });
      const jobs = await prisma.externalJob.findMany({
        // In the order of the ids: the last one is where the next page goes on from.
        where: { integrationId: integration.id, id: { in: ids } },
        orderBy: [{ title: "asc" }, { id: "asc" }],
        take: limit,
      });
      return NextResponse.json({
        jobs,
        pagination: { limit, total, hasMore },
      });
    }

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

    if (!jobIds.every((id) => typeof id === "string" && id)) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Each jobIds entry must be text",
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

    // The other system does not say what kind of loss a job is, and it is fixed
    // once the job is saved here, so a guess could never be put right.
    const lossType = offeredJobType(body.jobType);
    if (!lossType) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Choose the type of loss for these jobs, then import them",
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
    errors.push(...missingFromSync(jobIds, externalJobs));

    const importedReport = async (reportId: string) =>
      prisma.report.findFirst({
        where: {
          id: reportId,
          ...(await ownRecords(session.user.id)),
          workspaceId,
        },
        select: { id: true, clientId: true, hazardType: true },
      });

    /** Counts a job whose report is already here, and gives it its client. */
    const alreadyImported = async (
      { externalId, clientExternalId }: (typeof externalJobs)[number],
      report: { id: string; hazardType: string },
      clientId: string | undefined,
      clientName: string | undefined,
      importedName?: string,
    ) => {
      // The type of loss is fixed once saved, so say the choice was not used.
      if (report.hazardType !== lossType.hazardType) {
        errors.push({
          id: externalId,
          error: `Already imported as ${report.hazardType}. The type of loss cannot be changed after that`,
        });
        return;
      }
      if (clientId && clientName && clientExternalId) {
        const where = {
          id: report.id,
          ...(await ownRecords(session.user.id)),
          workspaceId,
        };
        const client = { id: clientId, name: clientName };
        await prisma.$transaction(async (tx) => {
          // Only while the job is still theirs: a sync may have moved it.
          const theirs = await holdReportsOfSyncedClient(
            tx,
            integration.id,
            clientExternalId,
          );
          if (theirs.includes(report.id)) {
            await linkLateClient(tx, where, client, importedName);
          }
        });
      }
      imported.push(externalId);
    };

    const own = await ownRecords(session.user.id);
    const importJob = async (
      externalJob: (typeof externalJobs)[number],
    ): Promise<void> => {
      let clientId: string | undefined;
      let clientName: string | undefined;
      /** What the other system calls them. */
      let importedName: string | undefined;
      /** The client this job is for, if they have been imported. */
      const findClient = async (db: Prisma.TransactionClient) => {
        if (!externalJob.clientExternalId) return;
        const synced = await db.externalClient.findFirst({
          where: {
            integrationId: integration.id,
            externalId: externalJob.clientExternalId,
          },
        });
        importedName = synced?.name;
        clientName = importedName;
        if (!synced?.contactId) return;
        const kept = await db.client.findFirst({
          where: { id: synced.contactId, ...own, workspaceId },
          select: { id: true, name: true },
        });
        if (!kept) {
          throw new Error("External client link is outside the integration workspace");
        }
        clientId = kept.id;
        // The name kept here, which may have been corrected since.
        clientName = kept.name;
      };
      try {
        // Idempotent re-import: if this external job is already linked to a
        // Report that still exists, don't create a duplicate (RA-6968 — a
        // re-POST of the same jobIds previously created a second Report
        // every time).
        const existingReport = externalJob.claimId
          ? await importedReport(externalJob.claimId)
          : null;
        // A job imported before its client gets the client now.
        if (
          existingReport &&
          (existingReport.clientId || !externalJob.clientExternalId)
        ) {
          await alreadyImported(externalJob, existingReport, undefined, undefined);
          return;
        }

        if (existingReport) {
          await findClient(prisma);
          await alreadyImported(
            externalJob,
            existingReport,
            clientId,
            clientName,
            importedName,
          );
          return;
        }

        // Create a report for this job
        const { report, firstReport } = await prisma.$transaction(async (tx) => {
          // Held until this is saved. An import of the client either finishes
          // first and is seen here, or finds this job when it looks for theirs.
          if (externalJob.clientExternalId) {
            await holdSyncedClient(tx, integration.id, externalJob.clientExternalId);
          }
          await findClient(tx);
          const created = await tx.report.create({
            data: {
              userId: session.user.id,
              workspaceId,
              clientId,
              title: externalJob.title?.trim() || "Untitled job",
              description: externalJob.description || "",
              clientName: clientName || TO_BE_COMPLETED,
              propertyAddress: externalJob.address || TO_BE_COMPLETED,
              hazardType: lossType.hazardType,
              // The other system does not say who insures it.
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
              // Nor did a sync give it to another client.
              clientExternalId: externalJob.clientExternalId,
              integration: {
                id: integration.id,
                userId: session.user.id,
                workspaceId,
              },
            },
            data: { claimId: created.id },
          });
          if (linked.count !== 1) {
            throw new ImportedByAnotherRequestError();
          }
          // RA-7622: saved with the report, so a stop straight after this
          // cannot lose it, and once however many jobs or requests there are.
          return {
            report: created,
            firstReport: await saveFirstReportEvent(tx, session.user.id, {
              reportId: created.id,
            }),
          };
        });
        if (firstReport) {
          mirrorToPostHog(session.user.id, "first_report_saved", {
            reportId: report.id,
          });
        }

        imported.push(externalJob.externalId);
      } catch (err) {
        if (err instanceof ImportedByAnotherRequestError) {
          try {
            // It is in RestoreAssist, which is what was asked for.
            const now = await prisma.externalJob.findUnique({
              where: { id: externalJob.id },
              select: { claimId: true },
            });
            const theirs = now?.claimId ? await importedReport(now.claimId) : null;
            if (theirs) {
              // It may have been made before this job's client was here.
              await alreadyImported(
                externalJob,
                theirs,
                clientId,
                clientName,
                importedName,
              );
              return;
            }
          } catch (error) {
            // This job's failure alone: the rest are still to be imported.
            console.error("External job import check failed:", error);
          }
        }
        console.error("External job import error:", err);
        errors.push({
          id: externalJob.externalId,
          error: INTEGRATION_IMPORT_FAILURE_MESSAGE,
        });
      }
    };
    for (const externalJob of externalJobs) await importJob(externalJob);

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
