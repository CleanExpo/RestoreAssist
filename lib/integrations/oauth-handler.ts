import type { Prisma } from "@prisma/client";
import { noConnection } from "@/lib/integrations/connection";
import { ConnectionChangedError, companyOf, nameCompany } from "@/lib/integrations/synced-marks";
import { XERO_BINDING_SELECT, updateXeroBinding } from "@/lib/services/xero/binding";
/**
 * OAuth Handler Utilities
 * Provides encryption, decryption, and token management for external integrations
 */

import crypto from "crypto";
import { prisma } from "@/lib/prisma";
import { encrypt, decrypt } from "@/lib/credential-vault";
import { isOAuthIntegration } from "./identity";
import { accountsServerForRegion, resolveZohoRegion } from "./zoho/regions";

/** Identity failures must never become provider calls or integration mutations. */
export class InvalidOAuthIntegrationError extends Error {
  constructor() {
    super("Invalid OAuth integration identity or provider");
    this.name = "InvalidOAuthIntegrationError";
  }
}

export async function assertOAuthIntegration(
  integrationId: string,
  expectedProvider?: string,
): Promise<void> {
  const integration = await prisma.integration.findUnique({
    where: { id: integrationId },
    select: { provider: true, name: true, icon: true, config: true, tenantId: true, realmId: true, companyId: true, tokenExpiresAt: true },
  });
  if (!integration || !isOAuthIntegration(integration, expectedProvider)) {
    throw new InvalidOAuthIntegrationError();
  }
}

/** The connection something began with. */
export interface Held {
  config?: string | null;
  /** Its renewal token as it is stored, when only that one will do. */
  sealed?: string | null;
}

/** The row, while it is still connected and still that connection. */
const stillHeld = (id: string, held?: Held) => ({
  id,
  ...(held ? { config: held.config ?? null } : {}),
  ...(held?.sealed !== undefined ? { refreshToken: held.sealed } : {}),
  status: { not: "DISCONNECTED" as const },
});

/**
 * Encrypt a token for secure storage (delegates to credential vault)
 */
export function encryptToken(token: string): string {
  return encrypt(token);
}

/**
 * Decrypt a stored token (delegates to credential vault)
 */
export function decryptToken(encryptedToken: string): string {
  return decrypt(encryptedToken);
}

/**
 * Store OAuth tokens for an integration
 */
export async function storeTokens(
  integrationId: string,
  accessToken: string,
  refreshToken?: string,
  expiresIn?: number, // seconds until expiry
  expectedProvider?: string,
  options: {
    status?: "CONNECTED" | "DISCONNECTED";
    clearTenantId?: boolean;
    tenantId?: string;
    /** A refresh: kept only for the connection, and the token, it renews. */
    renews?: Held;
  } = {},
): Promise<void> {
  await assertOAuthIntegration(integrationId, expectedProvider);
  const encryptedAccess = encryptToken(accessToken);
  const encryptedRefresh = refreshToken ? encryptToken(refreshToken) : null;

  const tokenExpiresAt = expiresIn
    ? new Date(Date.now() + expiresIn * 1000)
    : null;

  const data = {
    accessToken: encryptedAccess,
    refreshToken: encryptedRefresh,
    tokenExpiresAt,
    status: options.status ?? "CONNECTED",
    ...(options.clearTenantId ? { tenantId: null } : {}),
    ...(options.tenantId ? { tenantId: options.tenantId } : {}),
    syncError: null,
  };
  if (options.renews) {
    const { count } = await prisma.integration.updateMany({
      where: stillHeld(integrationId, options.renews),
      data,
    });
    if (count === 0) throw new ConnectionChangedError();
    return;
  }
  await prisma.integration.update({ where: { id: integrationId }, data });
}

/**
 * Retrieve decrypted tokens for an integration
 */
export async function getTokens(integrationId: string, expectedProvider?: string): Promise<{
  accessToken: string | null;
  refreshToken: string | null;
  tokenExpiresAt: Date | null;
  isExpired: boolean;
  tenantId?: string | null;
  realmId?: string | null;
} & Held> {
  const integration = await prisma.integration.findUnique({
    where: { id: integrationId },
    select: {
      provider: true,
      name: true,
      icon: true,
      config: true,
      tenantId: true,
      realmId: true,
      companyId: true,
      accessToken: true,
      refreshToken: true,
      tokenExpiresAt: true,
    },
  });

  if (!integration || !isOAuthIntegration(integration, expectedProvider)) {
    throw new InvalidOAuthIntegrationError();
  }

  const accessToken = integration.accessToken
    ? decryptToken(integration.accessToken)
    : null;
  const refreshToken = integration.refreshToken
    ? decryptToken(integration.refreshToken)
    : null;

  const isExpired = integration.tokenExpiresAt
    ? new Date() > integration.tokenExpiresAt
    : false;

  return {
    accessToken,
    refreshToken,
    tokenExpiresAt: integration.tokenExpiresAt,
    isExpired,
    tenantId: integration.tenantId,
    realmId: integration.realmId,
    config: integration.config,
    sealed: integration.refreshToken,
  };
}

/**
 * Mark integration as having an error
 */
export async function markIntegrationError(
  integrationId: string,
  error: string,
  expectedProvider?: string,
  held?: Held,
): Promise<void> {
  await assertOAuthIntegration(integrationId, expectedProvider);
  // A call that fails after somebody disconnected does not connect it again,
  // and says nothing of a connection it was not for.
  await prisma.integration.updateMany({
    where: stillHeld(integrationId, held),
    data: {
      status: "ERROR",
      syncError: error,
    },
  });
}

/**
 * Best-effort env-var lookup for a provider's OAuth client credentials.
 * Mirrors the non-dev-mode branch of getClientId/getClientSecret in
 * lib/integrations/base-client.ts (kept local here to avoid a circular
 * import — base-client.ts already imports from this module).
 */
function getProviderEnvCredential(
  provider: string,
  kind: "CLIENT_ID" | "CLIENT_SECRET",
): string | null {
  // Read at call time. Unknown providers return null, as an unset env var did.
  const credentials: Record<string, string | undefined> = {
    XERO_CLIENT_ID: process.env.XERO_CLIENT_ID,
    XERO_CLIENT_SECRET: process.env.XERO_CLIENT_SECRET,
    QUICKBOOKS_CLIENT_ID: process.env.QUICKBOOKS_CLIENT_ID,
    QUICKBOOKS_CLIENT_SECRET: process.env.QUICKBOOKS_CLIENT_SECRET,
    MYOB_CLIENT_ID: process.env.MYOB_CLIENT_ID,
    MYOB_CLIENT_SECRET: process.env.MYOB_CLIENT_SECRET,
    SERVICEM8_CLIENT_ID: process.env.SERVICEM8_CLIENT_ID,
    SERVICEM8_CLIENT_SECRET: process.env.SERVICEM8_CLIENT_SECRET,
    ASCORA_CLIENT_ID: process.env.ASCORA_CLIENT_ID,
    ASCORA_CLIENT_SECRET: process.env.ASCORA_CLIENT_SECRET,
    ZOHO_CLIENT_ID: process.env.ZOHO_CLIENT_ID,
    ZOHO_CLIENT_SECRET: process.env.ZOHO_CLIENT_SECRET,
  };
  const key = `${provider}_${kind}`;
  return (Object.hasOwn(credentials, key) ? credentials[key] : undefined) || null;
}

/**
 * Decrypt a stored token for the disconnect path, tolerating decrypt
 * failure (e.g. an encryption-key rotation, or a corrupt/legacy token).
 * A failure here must never block disconnect — the local null-out has to
 * run regardless, so the unusable token is simply treated as unavailable
 * and skipped for provider revocation.
 */
function safeDecryptToken(encryptedToken: string): string | null {
  try {
    return decryptToken(encryptedToken);
  } catch (err) {
    console.error("[oauth-handler] Token decrypt failed during disconnect:", err);
    return null;
  }
}

/**
 * Revoke a provider's OAuth tokens before we clear them locally (RA-6968).
 * Previously "disconnect" only cleared local state — the access/refresh
 * token remained live at the provider until it naturally expired, so a
 * "disconnected" integration's token could still be used to call the
 * provider's API. Best-effort: a revoke failure (network error, provider
 * outage, unsupported provider) is logged and never blocks the local
 * disconnect — a user must always be able to remove their own integration.
 */
async function revokeTokensAtProvider(
  provider: string,
  accessToken: string | null,
  refreshToken: string | null,
  binding?: { tenantId?: string | null; companyId?: string | null },
): Promise<void> {
  if (!accessToken && !refreshToken) return;

  try {
    if (provider === "XERO") {
      const clientId = getProviderEnvCredential("XERO", "CLIENT_ID");
      const clientSecret = getProviderEnvCredential("XERO", "CLIENT_SECRET");
      if (!clientId || !clientSecret) return;
      const auth = Buffer.from(`${clientId}:${clientSecret}`).toString(
        "base64",
      );
      for (const token of [refreshToken, accessToken].filter(
        (t): t is string => !!t,
      )) {
        await fetch("https://identity.xero.com/connect/revocation", {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Authorization: `Basic ${auth}`,
          },
          body: new URLSearchParams({ token }).toString(),
          signal: AbortSignal.timeout(8000),
        });
      }
    } else if (provider === "QUICKBOOKS") {
      const clientId = getProviderEnvCredential("QUICKBOOKS", "CLIENT_ID");
      const clientSecret = getProviderEnvCredential(
        "QUICKBOOKS",
        "CLIENT_SECRET",
      );
      if (!clientId || !clientSecret) return;
      const auth = Buffer.from(`${clientId}:${clientSecret}`).toString(
        "base64",
      );
      const token = refreshToken || accessToken;
      await fetch(
        "https://developer.api.intuit.com/v2/oauth2/tokens/revoke",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            Authorization: `Basic ${auth}`,
          },
          body: JSON.stringify({ token }),
          signal: AbortSignal.timeout(8000),
        },
      );
    } else if (provider === "ZOHO") {
      const token = refreshToken || accessToken;
      if (!token) return;
      const region = resolveZohoRegion({
        apiDomain: binding?.tenantId,
        companyId: binding?.companyId,
      });
      // Zoho reads the token from the query string. Log a static message on
      // failure so the URL, which contains the token, is never printed.
      try {
        await fetch(
          `${accountsServerForRegion(region)}/oauth/v2/token/revoke?token=${encodeURIComponent(token)}`,
          { method: "POST", signal: AbortSignal.timeout(8000) },
        );
      } catch {
        console.error("[oauth-handler] Zoho token revoke failed");
        return;
      }
    }
    // MYOB, SERVICEM8, ASCORA: no documented programmatic token-revocation
    // endpoint. Tokens are still nulled locally below so this app can no
    // longer use them; the provider-side token expires/rotates naturally.
  } catch (err) {
    console.error(
      `[oauth-handler] Provider token revoke failed for ${provider}:`,
      err,
    );
  }
}

/**
 * Mark integration as disconnected. Only the connection there is when this
 * begins: one made while the provider is being told is left alone. `held` is
 * for a connection read earlier, `deleteData` takes what it brought in with it.
 */
export async function disconnectIntegration(
  integrationId: string,
  expectedProvider?: string,
  { held, deleteData = false }: { held?: Held; deleteData?: boolean } = {},
): Promise<void> {
  const integration = await prisma.integration.findUnique({
    where: { id: integrationId },
    select: XERO_BINDING_SELECT,
  });

  if (!integration || !isOAuthIntegration(integration, expectedProvider)) {
    throw new InvalidOAuthIntegrationError();
  }

  if (
    held &&
    ((held.config ?? null) !== (integration.config ?? null) ||
      (held.sealed !== undefined && held.sealed !== integration.refreshToken))
  ) {
    throw new ConnectionChangedError();
  }

  if (integration) {
    // Decrypt failures (post key-rotation, or a corrupt/legacy token) must
    // never block disconnect — a broken integration is exactly the case a
    // user most needs to be able to disconnect. Treat an undecryptable
    // token as unavailable and simply skip revoking it at the provider;
    // the local null-out below still always runs.
    const accessToken = integration.accessToken
      ? safeDecryptToken(integration.accessToken)
      : null;
    const refreshToken = integration.refreshToken
      ? safeDecryptToken(integration.refreshToken)
      : null;
    await revokeTokensAtProvider(integration.provider, accessToken, refreshToken, {
      tenantId: integration.tenantId,
      companyId: integration.companyId,
    });
  }

  const data = {
      status: "DISCONNECTED",
      accessToken: null,
      refreshToken: null,
      tokenExpiresAt: null,
      tenantId: null,
      realmId: null,
      companyId: null,
      syncError: null,
      // What is running for it, or comes in late, is for no connection now.
      config: noConnection(),
  } as const;
  await prisma.$transaction(
    async (tx) => {
      const cleared =
        integration.provider === "XERO"
          ? (await updateXeroBinding(integration, data, tx)).ok
          : (
              await tx.integration.updateMany({
                where: {
                  id: integrationId,
                  config: integration.config ?? null,
                  ...(held?.sealed !== undefined ? { refreshToken: held.sealed } : {}),
                },
                data,
              })
            ).count > 0;
      if (!cleared) throw new ConnectionChangedError();
      if (deleteData) {
        await tx.externalClient.deleteMany({ where: { integrationId } });
        await tx.externalJob.deleteMany({ where: { integrationId } });
        return;
      }
      // Whose records these are cannot be told afterwards.
      await nameCompany(tx, integrationId, companyOf(integration));
    },
    { timeout: 15_000 },
  );
}

/**
 * Log a sync operation
 */
export async function logSync(
  integrationId: string,
  syncType: "CLIENTS" | "JOBS" | "FULL",
  status: "SUCCESS" | "FAILED" | "PARTIAL",
  recordsProcessed: number,
  recordsFailed: number = 0,
  errorMessage?: string,
  expectedProvider?: string,
  startedAt?: Date,
  tx?: Prisma.TransactionClient,
  held?: Held,
): Promise<void> {
  // The transaction holds the connection it was begun with.
  if (!tx) await assertOAuthIntegration(integrationId, expectedProvider);
  const db = tx ?? prisma;
  const lastSync = { lastSyncAt: new Date(), syncError: errorMessage || null };
  if (held) {
    const { count } = await db.integration.updateMany({
      where: stillHeld(integrationId, held),
      data: lastSync,
    });
    // It was for a connection that is no longer there.
    if (count === 0) return;
  }
  await db.integrationSyncLog.create({
    data: {
      integrationId,
      ...(startedAt ? { startedAt } : {}),
      syncType,
      status,
      recordsProcessed,
      recordsFailed,
      errorMessage,
      completedAt: new Date(),
    },
  });

  // Update last sync time on integration
  if (!held) await db.integration.update({ where: { id: integrationId }, data: lastSync });
}

/**
 * OAuth state generation and validation
 */
/**
 * RA-1285: OAuth state generation now persists the nonce to DB so it can
 * be validated once + invalidated on use. Previous impl encoded state as
 * base64 JSON with the nonce never looked up — replay attacks within the
 * 10-min TTL were possible. Now: generate → store → callback looks up
 * by nonce → marks used → rejects second use.
 */
export async function generateOAuthState(
  userId: string,
  provider: string,
  context?: {
    integrationId?: string;
    redirectUri?: string;
    codeVerifier?: string;
  },
): Promise<string> {
  const nonce = crypto.randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 min TTL

  await (prisma as any).oAuthStateNonce.create({
    data: { nonce, userId, provider, expiresAt, ...context },
  });

  // The nonce IS the state — no JSON payload required. userId and
  // provider are resolved from the DB row on callback.
  return nonce;
}

export async function validateOAuthState(state: string): Promise<{
  userId: string;
  provider: string;
  integrationId?: string | null;
  redirectUri?: string | null;
  codeVerifier?: string | null;
  /** When the sign-in was begun. */
  createdAt?: Date;
} | null> {
  try {
    // One-shot: findUnique → check expiry + usedAt → mark used. Using
    // updateMany with a usedAt=null guard makes it atomic; count 0
    // means someone else already consumed it (or it was invalid).
    const row = (await (prisma as any).oAuthStateNonce.findUnique({
      where: { nonce: state },
    })) as {
      userId: string;
      provider: string;
      integrationId: string | null;
      redirectUri: string | null;
      codeVerifier: string | null;
      expiresAt: Date;
      createdAt: Date;
      usedAt: Date | null;
    } | null;

    if (!row || row.usedAt || row.expiresAt < new Date()) {
      return null;
    }

    const result = await (prisma as any).oAuthStateNonce.updateMany({
      where: { nonce: state, usedAt: null },
      data: { usedAt: new Date() },
    });
    if (result.count === 0) return null; // race: used by another callback

    return {
      userId: row.userId,
      provider: row.provider,
      integrationId: row.integrationId,
      redirectUri: row.redirectUri,
      codeVerifier: row.codeVerifier,
      createdAt: row.createdAt,
    };
  } catch (err) {
    console.error("[oauth-handler] validateOAuthState error:", err);
    return null;
  }
}

/**
 * PKCE utilities for OAuth 2.0 with PKCE
 */
export function generatePKCE(): {
  codeVerifier: string;
  codeChallenge: string;
} {
  // Generate a cryptographically random code verifier (43-128 characters)
  const codeVerifier = crypto.randomBytes(32).toString("base64url");

  // Generate code challenge using SHA-256
  const codeChallenge = crypto
    .createHash("sha256")
    .update(codeVerifier)
    .digest("base64url");

  return { codeVerifier, codeChallenge };
}

/**
 * Provider-specific configuration
 */
export const PROVIDER_CONFIG = {
  XERO: {
    name: "Xero",
    icon: "/integrations/xero.svg",
    authUrl: "https://login.xero.com/identity/connect/authorize",
    tokenUrl: "https://identity.xero.com/connect/token",
    apiBaseUrl: "https://api.xero.com/api.xro/2.0",
    scopes: [
      "openid",
      "profile",
      "email",
      "offline_access",
      "accounting.contacts",
      "accounting.transactions",
    ],
    usePKCE: true,
  },
  QUICKBOOKS: {
    name: "QuickBooks",
    icon: "/integrations/quickbooks.svg",
    authUrl: "https://appcenter.intuit.com/connect/oauth2",
    tokenUrl: "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer",
    apiBaseUrl: "https://quickbooks.api.intuit.com/v3/company",
    scopes: ["com.intuit.quickbooks.accounting"],
    usePKCE: false,
  },
  MYOB: {
    name: "MYOB",
    icon: "/integrations/myob.svg",
    authUrl: "https://secure.myob.com/oauth2/account/authorize",
    tokenUrl: "https://secure.myob.com/oauth2/v1/authorize",
    apiBaseUrl: "https://api.myob.com/accountright",
    scopes: ["CompanyFile"],
    usePKCE: false,
  },
  SERVICEM8: {
    name: "ServiceM8",
    icon: "/integrations/servicem8.svg",
    authUrl: "https://go.servicem8.com/oauth/authorize",
    tokenUrl: "https://go.servicem8.com/oauth/access_token",
    apiBaseUrl: "https://api.servicem8.com/api_1.0",
    scopes: ["read_clients", "read_jobs"],
    usePKCE: false,
  },
  ASCORA: {
    name: "Ascora",
    icon: "/integrations/ascora.svg",
    authUrl: "https://api.ascora.com.au/oauth/authorize",
    tokenUrl: "https://api.ascora.com.au/oauth/token",
    apiBaseUrl: "https://api.ascora.com.au/api/v1",
    scopes: ["read"],
    usePKCE: false,
  },
  ZOHO: {
    name: "Zoho CRM",
    icon: "/integrations/zoho-logo.svg",
    authUrl: "https://accounts.zoho.com.au/oauth/v2/auth",
    tokenUrl: "https://accounts.zoho.com.au/oauth/v2/token",
    apiBaseUrl: "https://www.zohoapis.com.au/crm/v6",
    scopes: [
      "ZohoCRM.modules.contacts.ALL",
      "ZohoCRM.modules.accounts.ALL",
      "ZohoCRM.modules.deals.ALL",
      "ZohoCRM.modules.leads.ALL",
    ],
    usePKCE: false,
  },
} as const;

export type IntegrationProvider = keyof typeof PROVIDER_CONFIG;
