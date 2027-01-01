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
import { Prisma, type ReportStatus } from "@prisma/client";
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
  COMPANY_CHANGED,
  CONNECTION_CHANGED,
  ImportRefusedError,
  missingFromSync,
} from "@/lib/integrations/sync-error";
import { apiError, fromException } from "@/lib/api-errors";
import { offeredJobType } from "@/lib/claims/claim-profiles";
import { TO_BE_COMPLETED, linkLateClient, lockReport } from "@/lib/clients/link-late-client";
import {
  holdSyncedClient,
  lockClient,
  lockSyncedJob,
} from "@/lib/clients/keep-client-details";
import { readPlace, stillHere, unimportedPage } from "@/lib/integrations/unimported";
import { TX } from "@/lib/integrations/save-synced";
import {
  ConnectionChangedError,
  customerProblem,
  cameIn,
  heldConnection,
  holdConnection,
  importSourceOf,
  isSentOut,
  notImportable,
  readMarks,
} from "@/lib/integrations/synced-marks";
import { sentOutDeals } from "@/lib/integrations/zoho/sent-out";
import { getOrganizationOwner } from "@/lib/organization-credits";
import { asTicked, countParam, readIds, readObject, readRows, searchParam } from "@/lib/integrations/import-request";
import { canCreateReport, deductCreditsAndTrackUsage } from "@/lib/report-limits";
import { saveFirstReportEvent } from "@/lib/analytics/first-report-saved";
import { mirrorToPostHog } from "@/lib/analytics/track";

/** Undoes this try: a sync gave the job to another client as it was read. */
class JobMovedError extends Error {}

/**
 * What the lists show. The other system's own answer is left out: it holds
 * prices, and not everybody who can open these lists may see those.
 */
const LISTED = {
  id: true,
  externalId: true,
  title: true,
  status: true,
  clientExternalId: true,
  address: true,
  description: true,
  claimId: true,
  lastSyncedAt: true,
};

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
    const page = countParam(searchParams.get("page"), 1);
    const limit = countParam(searchParams.get("limit"), 50, 100);
    const search = searchParam(searchParams.get("search"));
    const status = searchParam(searchParams.get("status"));

    if (searchParams.get("unimported") === "1") {
      const from = searchParams.get("after");
      const after = from ? readPlace(from) : null;
      if (from && !after) {
        return apiError(request, {
          code: "VALIDATION",
          message: "This list has changed. Load it again",
          status: 400,
        });
      }
      const { rows: jobs, total, version, hasMore, next, connection } = await unimportedPage(
        "jobs",
        integration.id,
        await ownRecords(session.user.id),
        { after, take: limit, search, status },
        (tx, ids) =>
          tx.externalJob.findMany({
            where: { integrationId: integration.id, id: { in: ids } },
            orderBy: { id: "asc" },
            take: limit,
            select: LISTED,
          }),
      );
      return NextResponse.json({
        // A copy this import cannot reach is not told of here.
        jobs: jobs.map((job) => ({ ...job, claimId: null })),
        pagination: { limit, total, version, hasMore, next },
        // Another one each time it is connected.
        connection,
      });
    }

    const where = {
      integrationId: integration.id,
      ...cameIn,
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
        select: LISTED,
        orderBy: [{ lastSyncedAt: "desc" }, { id: "asc" }],
      }),
      prisma.externalJob.count({ where }),
    ]);

    const importedAs = await stillHere(
      session.user.id,
      integration.workspaceId,
      "report",
      jobs.map((job) => job.claimId),
    );
    return NextResponse.json({
      jobs: jobs.map((job) => ({ ...job, claimId: importedAs(job.claimId) })),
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

    if (integration.status === "DISCONNECTED") {
      return apiError(request, {
        code: "CONFLICT",
        message: `${PROVIDER_CONFIG[provider].name} is disconnected. Connect it again, sync, then import`,
        status: 409,
      });
    }

    const workspaceId = integration.workspaceId ?? null;
    const source = importSourceOf(integration, PROVIDER_CONFIG[provider].name);
    const body = await readObject(request);
    // What was ticked was read from the connection the page was shown. A page
    // that does not say which is older than that, and so is its list.
    if ((body.connection ?? "") !== (source.connection.id ?? "")) {
      return apiError(request, {
        code: "CONFLICT",
        message: `${PROVIDER_CONFIG[provider].name} was connected again since this list was loaded. Load it again, then choose what to import`,
        status: 409,
      });
    }
    const jobIds = readIds(body.jobIds, "jobIds");
    if ("problem" in jobIds) {
      return apiError(request, {
        code: "VALIDATION",
        message: jobIds.problem,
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
        externalId: { in: jobIds.filter((id) => !isSentOut(id)) },
      },
      select: { id: true, externalId: true },
      take: jobIds.length,
    });

    // Import to reports/claims
    const imported: string[] = [];
    const errors: Array<{ id: string; error: string }> = [];
    const { ticked, errors: outOfDate } = asTicked(externalJobs, readRows(body.rows));
    errors.push(...missingFromSync(jobIds, externalJobs), ...outOfDate);

    const own = await ownRecords(session.user.id);
    const connection = heldConnection({ ...integration, userId: session.user.id });
    // Whose reports are counted: see `deductCreditsAndTrackUsage`.
    const payer = (await getOrganizationOwner(session.user.id)) ?? session.user.id;
    const saveJob = (
      { id, externalId }: { id: string; externalId: string },
      allowance: Awaited<ReturnType<typeof canCreateReport>>,
    ) =>
      prisma.$transaction(async (tx) => {
        // First, as every new report takes the count and then the client.
        await tx.$queryRaw(
          Prisma.sql`SELECT "id" FROM "User" WHERE "id" = ${payer} FOR NO KEY UPDATE`,
        );
        // Somebody may disconnect, or connect again, part way through.
        await holdConnection(tx, integration.id, connection);
        const key = { id, integrationId: integration.id };
        // Held until this is saved. An import of the client either finishes
        // first and is seen here, or finds this job when it looks for theirs.
        const seen = await tx.externalJob.findUniqueOrThrow({
          where: key,
          select: { clientExternalId: true, externalId: true },
        });
        // Put away with the company it is from, which is not connected now.
        if (seen.externalId !== externalId) throw new ImportRefusedError(COMPANY_CHANGED);
        if (seen.clientExternalId) {
          await holdSyncedClient(tx, integration.id, seen.clientExternalId);
        }
        const synced = seen.clientExternalId
          ? await tx.externalClient.findUnique({
              where: {
                integrationId_externalId: {
                  integrationId: integration.id,
                  externalId: seen.clientExternalId,
                },
              },
              select: { name: true, contactId: true, rawData: true, lastSyncedAt: true },
            })
          : null;
        const isGone = synced !== null && readMarks(synced.rawData).gone === true;
        // Not who they are now, so nothing is given to them.
        const unread = synced && customerProblem(synced, source);
        // Gone means deleted here, so there is no client until they are
        // imported again. One that is there but out of reach is refused.
        // One the other system no longer has is given to nobody.
        const kept =
          synced?.contactId &&
          !isGone &&
          !unread &&
          (await lockClient(tx, synced.contactId))
            ? await tx.client.findFirst({
                where: { id: synced.contactId, ...own, workspaceId },
                select: { id: true, name: true },
              })
            : undefined;
        if (kept === null) {
          throw new Error("External client link is outside the integration workspace");
        }

        // As it is now: a sync may have corrected it since the list was read,
        // or another request imported it.
        await lockSyncedJob(tx, integration.id, externalId);
        const externalJob = await tx.externalJob.findUniqueOrThrow({ where: key });
        if (externalJob.externalId !== externalId) throw new ImportRefusedError(COMPANY_CHANGED);
        if (externalJob.clientExternalId !== seen.clientExternalId) {
          throw new JobMovedError();
        }

        // Idempotent re-import: a job whose report still exists does not get a
        // second one (RA-6968).
        // Held, so it cannot be deleted just before this says it is here.
        const existing = externalJob.claimId && (await lockReport(tx, externalJob.claimId))
          ? await tx.report.findFirst({
              where: { id: externalJob.claimId, ...own, workspaceId },
              select: { id: true, clientId: true, hazardType: true },
            })
          : null;
        const refused = notImportable(externalJob, source);
        if (existing) {
          // A job imported before its client gets the client now.
          if (
            kept &&
            !refused &&
            !existing.clientId &&
            existing.hazardType === lossType.hazardType
          ) {
            await linkLateClient(
              tx,
              { id: existing.id, ...own, workspaceId },
              kept,
              synced?.name,
            );
          }
          return { existing };
        }

        if (refused) throw new ImportRefusedError(refused);
        if (unread) throw new ImportRefusedError(`Its customer: ${unread}`);
        // It may have been sent since the last sync, or while that was reading.
        if (
          provider === "ZOHO" &&
          (await sentOutDeals(tx, integration.id, session.user.id, [externalJob])).size > 0
        ) {
          throw new ImportRefusedError("RestoreAssist sent this one there, so it is here already");
        }

        // Counted like any other new report, and undone with it if it fails.
        if (!allowance.allowed) {
          throw new ImportRefusedError(allowance.reason || "Cannot create report");
        }
        await deductCreditsAndTrackUsage(session.user.id, tx);
        const report = await tx.report.create({
          data: {
            userId: session.user.id,
            workspaceId,
            clientId: kept?.id,
            title: externalJob.title?.trim() || "Untitled job",
            description: externalJob.description || "",
            // The name kept here, which may have been corrected since.
            // One who is gone there is nobody's customer until they are back.
            clientName: kept?.name || (isGone ? "" : synced?.name) || TO_BE_COMPLETED,
            propertyAddress: externalJob.address || TO_BE_COMPLETED,
            hazardType: lossType.hazardType,
            // The other system does not say who insures it.
            insuranceType: "UNKNOWN",
            status: mapExternalStatusToReportStatus(externalJob.status),
          },
          select: { id: true },
        });
        await tx.externalJob.update({
          where: {
            id: externalJob.id,
            integration: { id: integration.id, userId: session.user.id, workspaceId },
          },
          data: { claimId: report.id },
          select: { id: true },
        });
        // RA-7622: saved with the report, so a stop straight after this
        // cannot lose it, and once however many jobs or requests there are.
        const firstReport = await saveFirstReportEvent(tx, session.user.id, {
          reportId: report.id,
        });
        return { report, firstReport };
      }, TX);

    const importJob = async (
      row: { id: string; externalId: string },
      triesLeft: number,
    ): Promise<void> => {
      const { externalId } = row;
      try {
        // Asked each time, because the one before may have been the last.
        const saved = await saveJob(row, await canCreateReport(session.user.id));
        if (saved.existing && saved.existing.hazardType !== lossType.hazardType) {
          // The type of loss is fixed once saved, so say the choice was not used.
          errors.push({
            id: externalId,
            error: `Already imported as ${saved.existing.hazardType}. The type of loss cannot be changed after that`,
          });
          return;
        }
        if (saved.firstReport) {
          mirrorToPostHog(session.user.id, "first_report_saved", {
            reportId: saved.report.id,
          });
        }
        imported.push(externalId);
      } catch (err) {
        // Nothing was saved: the job moved, or another request held what it needs.
        const again = err instanceof JobMovedError || (err as { code?: string })?.code === "P2034";
        if (again && triesLeft > 0) {
          return importJob(row, triesLeft - 1);
        }
        if (err instanceof ConnectionChangedError) {
          errors.push({ id: externalId, error: CONNECTION_CHANGED });
          return;
        }
        if (err instanceof ImportRefusedError) {
          errors.push({ id: externalId, error: err.message });
          return;
        }
        if (err instanceof Error && err.message === "INSUFFICIENT_CREDITS") {
          errors.push({
            id: externalId,
            error: "No reports left on this plan. Please subscribe to continue",
          });
          return;
        }
        // This job's failure alone: the rest are still to be imported.
        console.error("External job import error:", err);
        errors.push({ id: externalId, error: INTEGRATION_IMPORT_FAILURE_MESSAGE });
      }
    };
    for (const row of ticked) await importJob(row, 2);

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
