/**
 * External Clients Route
 * GET /api/integrations/oauth/[provider]/clients - List synced clients
 * POST /api/integrations/oauth/[provider]/clients - Import selected clients
 *
 * REQUIRES: Active paid subscription
 */

import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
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
import {
  fillBlankClientDetails,
  lockClient,
} from "@/lib/clients/keep-client-details";
import { linkLateClient } from "@/lib/clients/link-late-client";
import { unimportedPage } from "@/lib/integrations/unimported";

/** Refused for a reason the person can act on. The message is shown to them. */
class ImportRefusedError extends Error {}

/** Undoes this import: another request imported the client first. */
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
    // Get synced clients
    const { searchParams } = new URL(request.url);
    const page = parseInt(searchParams.get("page") || "1");
    const limit = Math.min(parseInt(searchParams.get("limit") || "50"), 100);
    const search = searchParams.get("search") || "";

    if (searchParams.get("unimported") === "1") {
      const { ids, total, hasMore } = await unimportedPage("clients", integration.id, {
        after: searchParams.get("after"),
        take: limit,
      });
      const clients = await prisma.externalClient.findMany({
        // In the order of the ids: the last one is where the next page goes on from.
        where: { integrationId: integration.id, id: { in: ids } },
        orderBy: [{ name: "asc" }, { id: "asc" }],
        take: limit,
      });
      return NextResponse.json({
        clients,
        pagination: { limit, total, hasMore },
      });
    }

    const where = {
      integrationId: integration.id,
      ...(search
        ? {
            OR: [
              { name: { contains: search, mode: "insensitive" as const } },
              { email: { contains: search, mode: "insensitive" as const } },
            ],
          }
        : {}),
    };

    const [clients, total] = await Promise.all([
      prisma.externalClient.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: { name: "asc" },
      }),
      prisma.externalClient.count({ where }),
    ]);

    return NextResponse.json({
      clients,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (error) {
    return fromException(request, error, { stage: "integration-clients-list" });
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
    const { clientIds } = body;

    if (!clientIds || !Array.isArray(clientIds) || clientIds.length === 0) {
      return apiError(request, {
        code: "VALIDATION",
        message: "clientIds array is required",
        status: 400,
      });
    }

    if (!clientIds.every((id) => typeof id === "string" && id)) {
      return apiError(request, {
        code: "VALIDATION",
        message: "Each clientIds entry must be text",
        status: 400,
      });
    }

    if (clientIds.length > 100) {
      return apiError(request, {
        code: "VALIDATION",
        message: "clientIds is limited to 100 entries per request",
        status: 400,
      });
    }

    // Get external clients
    const externalClients = await prisma.externalClient.findMany({
      where: {
        integrationId: integration.id,
        externalId: { in: clientIds },
      },
      take: clientIds.length,
    });

    // Import to contacts
    const imported: string[] = [];
    const errors: Array<{ id: string; error: string }> = missingFromSync(
      clientIds,
      externalClients,
    );

    const linkedClient = async (contactId: string) =>
      prisma.client.findFirst({
        where: { id: contactId, ...(await ownRecords(session.user.id)), workspaceId },
        select: { id: true },
      });

    /** Whether another request has linked it. Not knowing counts as no. */
    const linkedByNow = async (id: string): Promise<boolean> => {
      try {
        const now = await prisma.externalClient.findUnique({
          where: { id },
          select: { contactId: true },
        });
        return Boolean(now?.contactId && (await linkedClient(now.contactId)));
      } catch (err) {
        // The other records still have to be imported, and counted.
        console.error("External client import check failed:", err);
        return false;
      }
    };

    const importRecord = async (
      externalClient: (typeof externalClients)[number],
      lastTry: boolean,
    ): Promise<void> => {
      try {
        // Idempotent re-import: if this external record is already linked to
        // a Client that still exists, don't create another one.
        if (externalClient.contactId && (await linkedClient(externalClient.contactId))) {
          imported.push(externalClient.externalId);
          return;
        }

        // Client.email is required and unique per (userId, email). External
        // records without an email would otherwise all collide on "" - give
        // each one a stable per-record placeholder instead. New placeholders
        // use @client.invalid (RFC 6761). Leftover @client.local rows from
        // earlier imports must be reused, not duplicated.
        const trimmedEmail = externalClient.email?.trim() ?? "";
        const invalidPlaceholder = `ext-${integration.id}-${externalClient.externalId}@client.invalid`;
        const localPlaceholder = `ext-${integration.id}-${externalClient.externalId}@client.local`;
        let email = trimmedEmail;
        if (!email) {
          const existingPlaceholder = await prisma.client.findFirst({
            where: {
              ...(await ownRecords(session.user.id)),
              workspaceId,
              email: { in: [invalidPlaceholder, localPlaceholder] },
            },
            select: { email: true },
          });
          email = existingPlaceholder?.email ?? invalidPlaceholder;
        }

        const own = await ownRecords(session.user.id);
        await prisma.$transaction(async (tx) => {
          // Email is unique for the user across all workspaces.
          const sameEmail = await tx.client.findFirst({
            where: { ...own, email },
            select: { id: true, workspaceId: true },
          });
          if (sameEmail && sameEmail.workspaceId !== workspaceId) {
            throw new Error("Client email belongs to another workspace");
          }

          let contactId: string;
          // Still there, and nobody has corrected its email since.
          const held = sameEmail && (await lockClient(tx, sameEmail.id));
          if (sameEmail && held?.email === email) {
            // Two people can share a mailbox. The second is not the first, so
            // say so rather than fold them into one client.
            const other = await tx.externalClient.findFirst({
              where: {
                integrationId: integration.id,
                contactId: sameEmail.id,
                id: { not: externalClient.id },
              },
              select: { name: true },
            });
            if (other) {
              throw new ImportRefusedError(
                `Uses the same email as ${other.name}, who is already imported. Change one of the emails, sync, then retry`,
              );
            }
            // This client is already in RestoreAssist. Its details are what the
            // business keeps here, so only the empty ones are filled in.
            contactId = sameEmail.id;
            await fillBlankClientDetails(tx, contactId, externalClient);
          } else {
            const created = await tx.client.create({
              data: {
                userId: session.user.id,
                workspaceId,
                name: externalClient.name,
                email,
                phone: externalClient.phone,
                address: externalClient.address,
              },
              select: { id: true },
            });
            contactId = created.id;
          }

          // Only if nobody imported it since we read it: otherwise the client
          // made above is undone with it.
          const linked = await tx.externalClient.updateMany({
            where: {
              id: externalClient.id,
              integrationId: integration.id,
              contactId: externalClient.contactId ?? null,
            },
            data: { contactId },
          });
          if (linked.count !== 1) throw new ImportedByAnotherRequestError();

          // Their jobs that were imported first get them now.
          const jobs = await tx.externalJob.findMany({
            where: {
              integrationId: integration.id,
              clientExternalId: externalClient.externalId,
              claimId: { not: null },
            },
            select: { claimId: true },
          });
          if (jobs.length > 0) {
            const client = await tx.client.findUniqueOrThrow({
              where: { id: contactId },
              select: { id: true, name: true },
            });
            await linkLateClient(
              tx,
              { ...own, workspaceId, id: { in: jobs.flatMap((job) => job.claimId ?? []) } },
              client,
            );
          }
        });

        imported.push(externalClient.externalId);
      } catch (err) {
        if (err instanceof ImportRefusedError) {
          errors.push({ id: externalClient.externalId, error: err.message });
          return;
        }
        // Two requests at once: the other may have linked it, or made the
        // client with this email a moment before this one could.
        if (
          err instanceof ImportedByAnotherRequestError ||
          (err as { code?: string }).code === "P2002"
        ) {
          if (await linkedByNow(externalClient.id)) {
            imported.push(externalClient.externalId);
            return;
          }
          // The client with this email is there now, so this try finds it.
          if (!lastTry) return importRecord(externalClient, true);
        }
        console.error("External client import error:", err);
        errors.push({
          id: externalClient.externalId,
          error: INTEGRATION_IMPORT_FAILURE_MESSAGE,
        });
      }
    };
    for (const externalClient of externalClients) {
      await importRecord(externalClient, false);
    }

    // RA-7663 — same truth-telling as the jobs import: nothing imported and at
    // least one failure is a failed import (422), never success: true.
    const failed = errors.length;
    const nothingImported = imported.length === 0 && failed > 0;
    return NextResponse.json(
      {
        success: !nothingImported,
        imported: imported.length,
        failed,
        errors,
        message:
          `Imported ${imported.length} clients from ${PROVIDER_CONFIG[provider].name}` +
          (failed > 0 ? `; ${failed} could not be imported` : ""),
      },
      { status: nothingImported ? 422 : 200 },
    );
  } catch (error) {
    return fromException(request, error, {
      stage: "integration-clients-import",
    });
  }
}
