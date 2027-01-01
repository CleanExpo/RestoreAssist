/**
 * OAuth Callback Route
 * GET /api/integrations/oauth/[provider]/callback
 * Handles OAuth callback and token exchange
 */

import {
  classifyOAuthCallbackFailure,
  oauthRedirectQuery,
  providerErrorCode,
  type OAuthErrorCode,
  type OAuthSuccessCode,
} from "@/lib/integrations/oauth-callback-failure";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { selectOAuthIntegration } from "@/lib/services/integrations/select-oauth";
import {
  validateOAuthState,
  storeTokens,
  PROVIDER_CONFIG,
  type IntegrationProvider,
} from "@/lib/integrations/oauth-handler";
import { createClientForIntegration } from "@/lib/integrations";
import { companyOf, doneConnecting, startConnecting } from "@/lib/integrations/synced-marks";
import { isIntegrationDevMode } from "@/lib/integrations/dev-mode";
import { track, isFirstTime } from "@/lib/analytics/track";
import { applyRateLimit } from "@/lib/rate-limiter";
import { regionFromAccountsServer, regionFromLocation } from "@/lib/integrations/zoho/regions";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ provider: string }> },
) {
  try {
    const rateLimited = await applyRateLimit(request, {
      maxRequests: 30,
      windowMs: 15 * 60 * 1000,
      prefix: "integration-oauth-callback",
    });
    if (rateLimited) return rateLimited;

    const { provider: providerParam } = await params;
    const provider = providerParam.toUpperCase() as IntegrationProvider;

    // Validate provider
    if (!PROVIDER_CONFIG[provider]) {
      return redirectWithError(request, "invalid_provider", providerParam);
    }

    const { searchParams } = new URL(request.url);
    const code = searchParams.get("code");
    const state = searchParams.get("state");
    const error = searchParams.get("error");
    const errorDescription = searchParams.get("error_description");

    // Handle OAuth errors
    if (error) {
      console.error("OAuth error:", error, errorDescription);
      return redirectWithError(request, providerErrorCode(error), providerParam);
    }

    if (!code || !state) {
      return redirectWithError(request, "missing_code_or_state", providerParam);
    }

    // Validate state (RA-1285: now async — DB-backed one-time-use nonce)
    const stateData = await validateOAuthState(state);
    if (!stateData) {
      return redirectWithError(request, "invalid_state", providerParam);
    }

    // Verify state provider matches URL provider (RA-6967: state/provider mismatch)
    if (stateData.provider !== provider) {
      return redirectWithError(request, "state_provider_mismatch", providerParam);
    }

    // Find the exact integration bound to this one-time state. The fallback
    // keeps callbacks issued before the PKCE-context migration valid.
    const selection = await selectOAuthIntegration({
      prisma, userId: stateData.userId, provider,
      integrationId: stateData.integrationId ?? undefined,
    });
    const integration = selection.ok ? selection.data : null;

    if (!integration) {
      return redirectWithError(request, "integration_not_found", providerParam);
    }

    // Handle mock auth code in development mode
    if (isIntegrationDevMode() && code === "mock-auth-code") {
      // Store mock tokens
      await storeTokens(
        integration.id,
        `mock-access-token-${provider.toLowerCase()}`,
        `mock-refresh-token-${provider.toLowerCase()}`,
        3600,
        provider,
      );

      // Update integration status to connected
      await prisma.integration.update({
        where: { id: integration.id },
        data: {
          status: "CONNECTED",
          tenantId:
            provider === "XERO" || provider === "MYOB"
              ? "mock-tenant-id"
              : provider === "ZOHO"
                ? "https://www.zohoapis.com.au"
                : null,
          realmId: provider === "QUICKBOOKS" ? "mock-realm-id" : null,
          companyId:
            provider === "SERVICEM8" || provider === "ASCORA"
              ? "mock-company-id"
              : provider === "ZOHO"
                ? "AU"
                : null,
          config: null,
          lastSyncAt: new Date(),
        },
      });

      // RA-1246 — first_integration_connected (first-time only)
      if (await isFirstTime(stateData.userId, "first_integration_connected")) {
        track(stateData.userId, "first_integration_connected", {
          provider,
          devMode: true,
        }).catch(() => {});
      }

      // Redirect to integrations page with success
      return redirectToIntegrations(request, { success: "connected_dev" }, providerParam);
    }

    // Parse stored config for redirect URI and code verifier
    let config: { redirectUri?: string; codeVerifier?: string } = {};
    if (integration.config) {
      try {
        config = JSON.parse(integration.config);
      } catch {
        // Ignore parse errors
      }
    }

    const redirectUri =
      stateData.redirectUri ||
      config.redirectUri ||
      `${process.env.NEXTAUTH_URL}/api/integrations/oauth/${providerParam.toLowerCase()}/callback`;

    if (provider === "ZOHO") {
      const hinted =
        regionFromAccountsServer(searchParams.get("accounts-server")) ??
        regionFromLocation(searchParams.get("location"));
      if (hinted) {
        await prisma.integration.update({
          where: { id: integration.id },
          data: { companyId: hinted },
        });
      }
    }

    // From here nothing is imported or synced until it is settled whose records
    // are whose.
    const before = companyOf({ ...integration, provider });
    const connecting = await startConnecting(prisma, integration.id, before);

    // Create client and exchange code for tokens
    try {
      const client = await createClientForIntegration(integration.id);
      await client.exchangeCodeForTokens(
        code,
        redirectUri,
        stateData.codeVerifier || config.codeVerifier,
      );
    } catch (error) {
      // No new credentials were kept, so it is still the connection it was.
      await prisma.integration.updateMany({
        where: {
          id: integration.id,
          config: connecting,
          tokenExpiresAt: integration.tokenExpiresAt,
          tenantId: integration.tenantId,
        },
        data: { config: integration.config },
      });
      throw error;
    }

    // Handle QuickBooks realm ID from callback
    if (provider === "QUICKBOOKS") {
      const realmId = searchParams.get("realmId");
      if (realmId) {
        await prisma.integration.update({
          where: { id: integration.id },
          data: { realmId },
        });
      }
    }

    const ready = await selectOAuthIntegration({
      prisma, userId: stateData.userId, provider, integrationId: integration.id, requireReady: true,
    });
    if (!ready.ok) {
      return redirectWithError(request, "connection_not_ready", providerParam);
    }

    // Also takes away any stored state and code verifier.
    const done = await prisma.$transaction(
      (tx) =>
        doneConnecting(
          tx,
          { id: integration.id, provider },
          connecting,
          before,
          companyOf({ ...ready.data, provider }),
        ),
      { timeout: 15_000 },
    );
    if (!done) {
      return redirectWithError(request, "connection_not_ready", providerParam);
    }

    // RA-1246 — first_integration_connected (first-time only)
    if (await isFirstTime(stateData.userId, "first_integration_connected")) {
      track(stateData.userId, "first_integration_connected", {
        provider,
      }).catch(() => {});
    }

    // Redirect to integrations page with success
    return redirectToIntegrations(request, { success: "connected" }, providerParam);
  } catch (error) {
    const failure = classifyOAuthCallbackFailure(error);
    console.error("OAuth callback error:", failure.kind, error);
    const { provider: providerParam } = await params;
    return redirectWithError(request, failure.kind, providerParam);
  }
}

/** The only place this route builds a redirect; it takes codes, never text. */
function redirectToIntegrations(
  request: NextRequest,
  outcome: { error: OAuthErrorCode } | { success: OAuthSuccessCode },
  providerSegment: string,
): NextResponse {
  return NextResponse.redirect(
    new URL(
      `/dashboard/integrations?${oauthRedirectQuery(outcome, providerSegment)}`,
      process.env.NEXTAUTH_URL || request.nextUrl.origin,
    ),
  );
}

function redirectWithError(
  request: NextRequest,
  error: OAuthErrorCode,
  providerSegment: string,
): NextResponse {
  return redirectToIntegrations(request, { error }, providerSegment);
}
