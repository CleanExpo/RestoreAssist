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
    const errors: Array<{ id: string; error: string }> = [];

    for (const externalClient of externalClients) {
      try {
        // Idempotent re-import: if this external record is already linked to
        // a Client that still exists, don't create another one.
        if (externalClient.contactId) {
          const existingLink = await prisma.client.findFirst({
            where: { id: externalClient.contactId, userId: session.user.id, workspaceId },
            select: { id: true },
          });
          if (existingLink) {
            imported.push(externalClient.externalId);
            continue;
          }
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
              userId: session.user.id,
              workspaceId,
              email: { in: [invalidPlaceholder, localPlaceholder] },
            },
            select: { email: true },
          });
          email = existingPlaceholder?.email ?? invalidPlaceholder;
        }

        // Email is unique for the user across all workspaces. Refuse a
        // same-email row owned by another workspace before any update; the
        // scoped upsert below also protects a collision created after this read.
        // A client added by hand, from a job or from a report has no workspace
        // yet. It is this person's own, so it joins the workspace importing it.
        if (workspaceId) {
          await prisma.client.updateMany({
            where: { userId: session.user.id, email, workspaceId: null },
            data: { workspaceId },
          });
        }
        const sameEmail = await prisma.client.findFirst({
          where: { userId: session.user.id, email },
          select: { workspaceId: true },
        });
        if (sameEmail && sameEmail.workspaceId !== workspaceId) {
          throw new Error("Client email belongs to another workspace");
        }

        // Find-or-create so re-syncing the same external contact (by email)
        // links back to the same Client rather than duplicating it. When the
        // upsert adopts a pre-existing Client the user created, preserve their
        // curated phone/address: `?? undefined` tells Prisma "don't change"
        // rather than writing NULL over their data (matches the preserve-
        // existing convention in app/api/reports/initial-entry/route.ts).
        // `name` is always supplied (ExternalClient.name is required).
        const client = await prisma.client.upsert({
          // The global (userId, email) key can point at another workspace.
          // Include the source scope so that collision fails closed instead
          // of updating that other workspace's contact.
          where: { userId_email: { userId: session.user.id, email }, workspaceId },
          update: {
            name: externalClient.name,
            phone: externalClient.phone ?? undefined,
            address: externalClient.address ?? undefined,
          },
          create: {
            userId: session.user.id,
            workspaceId,
            name: externalClient.name,
            email,
            phone: externalClient.phone,
            address: externalClient.address,
          },
        });

        // Link external client to the client record
        await prisma.externalClient.update({
          where: { id: externalClient.id, integrationId: integration.id },
          data: { contactId: client.id },
        });

        imported.push(externalClient.externalId);
      } catch (err) {
        console.error("External client import error:", err);
        errors.push({
          id: externalClient.externalId,
          error: INTEGRATION_IMPORT_FAILURE_MESSAGE,
        });
      }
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
