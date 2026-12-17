/**
 * GET /api/oauth/business-email/[google|microsoft]/callback
 *
 * Completes the mailbox connection started by .../start. The one-shot state
 * nonce names the user, the provider and the return path; the organisation is
 * re-resolved from that user and must still be one they own. Tokens are
 * encrypted before they are stored (lib/email/business-sender.ts) and are
 * never logged. Every outcome redirects back with a short code.
 */
import { NextRequest, NextResponse } from "next/server";
import { validateOAuthState } from "@/lib/integrations/oauth-handler";
import { applyRateLimit } from "@/lib/rate-limiter";
import {
  businessEmailRedirectUri,
  exchangeMailboxCode,
  fetchMailboxAddress,
  MailboxSendError,
} from "@/lib/email/business-mailbox";
import { saveMailboxConnection } from "@/lib/email/business-sender";
import {
  nonceProvider,
  ownedOrganizationId,
  parseMailboxProvider,
  returnPath,
  type BusinessEmailReturn,
} from "@/lib/email/business-email-owner";
import { readEnv } from "@/lib/env";

const appUrl = (path: string) =>
  new URL(path, readEnv("NEXTAUTH_URL") ?? "http://localhost:3000");

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ provider: string }> },
) {
  const limited = await applyRateLimit(request, {
    maxRequests: 30,
    windowMs: 15 * 60 * 1000,
    prefix: "business-email-oauth-callback",
  });
  if (limited) return limited;

  const { provider: raw } = await params;
  const provider = parseMailboxProvider(raw);
  const url = new URL(request.url);
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");

  if (!provider || !state) {
    return NextResponse.redirect(appUrl(returnPath("settings", "invalid-request")));
  }
  const stateData = await validateOAuthState(state);
  if (!stateData || stateData.provider !== nonceProvider(provider) || !stateData.codeVerifier) {
    return NextResponse.redirect(appUrl(returnPath("settings", "invalid-state")));
  }
  const from: BusinessEmailReturn = stateData.redirectUri === "setup" ? "setup" : "settings";

  if (url.searchParams.get("error")) {
    return NextResponse.redirect(appUrl(returnPath(from, "declined")));
  }
  if (!code) {
    return NextResponse.redirect(appUrl(returnPath(from, "missing-code")));
  }

  const organizationId = await ownedOrganizationId(stateData.userId);
  if (!organizationId) {
    return NextResponse.redirect(appUrl(returnPath(from, "owner-only")));
  }

  try {
    const tokens = await exchangeMailboxCode({
      provider,
      code,
      codeVerifier: stateData.codeVerifier,
      redirectUri: businessEmailRedirectUri(provider),
    });
    const connectedEmail = await fetchMailboxAddress(provider, tokens.accessToken);
    await saveMailboxConnection(organizationId, {
      provider,
      connectedEmail,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresAt,
      connectedByUserId: stateData.userId,
    });
    return NextResponse.redirect(appUrl(returnPath(from, "connected")));
  } catch (err) {
    console.error(
      "[business-email/callback] connection failed:",
      err instanceof MailboxSendError ? err.kind : err instanceof Error ? err.name : "unknown",
    );
    return NextResponse.redirect(appUrl(returnPath(from, "connect-failed")));
  }
}
