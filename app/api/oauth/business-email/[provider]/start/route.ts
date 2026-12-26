/**
 * GET /api/oauth/business-email/[google|microsoft]/start?from=setup|settings
 *
 * Founder 17/12/2026: connect the business's own mailbox so customer email is
 * sent from its own address. Owner only. Asks for the narrowest send-only
 * permission (Gmail gmail.send, Microsoft Mail.Send); RestoreAssist cannot
 * read the inbox. PKCE verifier and return path live on the one-shot,
 * 10-minute OAuthStateNonce.
 */
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import crypto from "crypto";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { generatePKCE } from "@/lib/integrations/oauth-handler";
import { apiError, fromException } from "@/lib/api-errors";
import {
  buildGoogleSendAuthUrl,
  buildMicrosoftSendAuthUrl,
  businessEmailRedirectUri,
  googleClientCredentials,
  microsoftClientCredentials,
} from "@/lib/email/business-mailbox";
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
  try {
    const session = await getServerSession(authOptions);
    if (!session?.user?.id) {
      return apiError(request, { code: "UNAUTHORIZED", message: "Unauthorized", status: 401 });
    }
    const { provider: raw } = await params;
    const provider = parseMailboxProvider(raw);
    if (!provider) {
      return apiError(request, { code: "NOT_FOUND", message: "Not found", status: 404 });
    }
    const from: BusinessEmailReturn =
      new URL(request.url).searchParams.get("from") === "setup" ? "setup" : "settings";

    const organizationId = await ownedOrganizationId(session.user.id);
    if (!organizationId) {
      return NextResponse.redirect(appUrl(returnPath(from, "owner-only")));
    }

    const creds = provider === "GOOGLE" ? googleClientCredentials() : microsoftClientCredentials();
    if (!creds) {
      return NextResponse.redirect(appUrl(returnPath(from, "not-configured")));
    }

    const { codeVerifier, codeChallenge } = generatePKCE();
    const nonce = crypto.randomBytes(32).toString("hex");
    await prisma.oAuthStateNonce.create({
      data: {
        nonce,
        userId: session.user.id,
        provider: nonceProvider(provider),
        redirectUri: from,
        codeVerifier,
        expiresAt: new Date(Date.now() + 10 * 60 * 1000),
      },
    });

    const opts = {
      state: nonce,
      codeChallenge,
      redirectUri: businessEmailRedirectUri(provider),
      clientId: creds.clientId,
    };
    return NextResponse.redirect(
      provider === "GOOGLE" ? buildGoogleSendAuthUrl(opts) : buildMicrosoftSendAuthUrl(opts),
    );
  } catch (err) {
    return fromException(request, err, { stage: "business-email/start:get" });
  }
}
