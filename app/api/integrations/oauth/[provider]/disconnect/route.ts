/**
 * Disconnect Integration Route
 * POST /api/integrations/oauth/[provider]/disconnect
 * Disconnects an integration, revokes tokens at the provider where
 * supported, and clears local tokens.
 *
 * No subscription gate: RA-6968 — a user whose subscription has lapsed
 * (CANCELED/PAST_DUE) must still be able to disconnect/delete their own
 * integration data. Gating disconnect behind an active subscription trapped
 * lapsed users' tokens connected indefinitely.
 */

import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { selectOAuthIntegration } from "@/lib/services/integrations/select-oauth";
import {
  disconnectIntegration,
  PROVIDER_CONFIG,
  type IntegrationProvider,
} from "@/lib/integrations/oauth-handler";
import { apiError, fromException } from "@/lib/api-errors";
import { readObject } from "@/lib/integrations/import-request";
import { ConnectionChangedError } from "@/lib/integrations/synced-marks";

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

    // Disconnect integration, and optionally delete what it brought in. Both
    // together, so nothing of a connection made since is deleted.
    const { deleteData = false } = await readObject(request);
    if (typeof deleteData !== "boolean") {
      return apiError(request, {
        code: "VALIDATION",
        message: "deleteData must be true or false",
        status: 400,
      });
    }
    await disconnectIntegration(integration.id, provider, {
      held: { config: integration.config },
      deleteData,
    });

    return NextResponse.json({
      success: true,
      message: `${PROVIDER_CONFIG[provider].name} disconnected successfully`,
    });
  } catch (error) {
    if (error instanceof ConnectionChangedError) {
      return apiError(request, {
        code: "CONFLICT",
        message: "It was connected again meanwhile, so it was not disconnected. Try again",
        status: 409,
        stage: "integration-disconnect",
      });
    }
    return fromException(request, error, { stage: "integration-disconnect" });
  }
}
