/**
 * Base Integration Client
 * Abstract class that all provider clients extend
 */

import {
  getTokens,
  assertOAuthIntegration,
  storeTokens,
  markIntegrationError,
  logSync,
  PROVIDER_CONFIG,
  type IntegrationProvider,
} from "./oauth-handler";
import { isIntegrationDevMode, MOCK_CREDENTIALS } from "./dev-mode";
import { MOCK_CLIENTS, MOCK_JOBS } from "./mock-data";
import { prisma } from "@/lib/prisma";

export interface ExternalClientData {
  externalId: string;
  name: string;
  email?: string;
  phone?: string;
  address?: string;
  rawData?: Record<string, unknown>;
}

export interface ExternalJobData {
  externalId: string;
  title: string;
  status?: string;
  clientExternalId?: string;
  address?: string;
  description?: string;
  rawData?: Record<string, unknown>;
}

export interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  expires_in?: number;
  token_type?: string;
}

export abstract class BaseIntegrationClient {
  protected integrationId: string;
  protected provider: IntegrationProvider;
  protected config: (typeof PROVIDER_CONFIG)[IntegrationProvider];

  constructor(integrationId: string, provider: IntegrationProvider) {
    this.integrationId = integrationId;
    this.provider = provider;
    this.config = PROVIDER_CONFIG[provider];
  }

  /**
   * Get OAuth authorization URL
   */
  abstract getAuthUrl(redirectUri: string, state: string): string;

  /**
   * Exchange authorization code for tokens
   */
  abstract exchangeCodeForTokens(
    code: string,
    redirectUri: string,
    codeVerifier?: string,
  ): Promise<TokenResponse>;

  /**
   * Refresh access token using refresh token
   */
  abstract refreshAccessToken(): Promise<void>;

  /**
   * Fetch clients/customers from the external service
   */
  abstract fetchClients(): Promise<ExternalClientData[]>;

  /**
   * Fetch jobs/projects from the external service
   */
  abstract fetchJobs(): Promise<ExternalJobData[]>;

  /**
   * Make an authenticated API request
   */
  protected async makeRequest<T>(
    endpoint: string,
    options: RequestInit = {},
  ): Promise<T> {
    const tokens = await getTokens(this.integrationId, this.provider);

    if (!tokens.accessToken) {
      throw new Error("No access token available");
    }

    // RA-1220 — proactive refresh. Previously this only refreshed AFTER the
    // token had expired (tokens.isExpired), but expiry can race against the
    // outbound request: token valid when getTokens() runs, expires by the time
    // fetch() hits the provider, response = 401, user sees a failure that
    // should have been transparent. Mirror the Xero token-manager (RA-868)
    // pattern: refresh if token will expire within the next 5 minutes.
    const FIVE_MINUTES_MS = 5 * 60 * 1000;
    const needsRefresh =
      tokens.isExpired ||
      (tokens.tokenExpiresAt != null &&
        tokens.tokenExpiresAt.getTime() - Date.now() < FIVE_MINUTES_MS);
    if (needsRefresh && tokens.refreshToken) {
      await this.refreshAccessToken();
      // Re-fetch tokens after refresh
      const newTokens = await getTokens(this.integrationId, this.provider);
      if (!newTokens.accessToken) {
        throw new Error("Failed to refresh access token");
      }
      tokens.accessToken = newTokens.accessToken;
    }

    const url = `${this.config.apiBaseUrl}${endpoint}`;
    const headers = new Headers(options.headers);
    headers.set("Authorization", `Bearer ${tokens.accessToken}`);
    headers.set("Accept", "application/json");

    // RA-6942 — bound the outbound provider call so a hung connection cannot
    // stall the request indefinitely (mirrors the ABR lookup timeout pattern).
    const response = await fetch(url, {
      ...options,
      headers,
      signal: AbortSignal.timeout(15000),
    });

    if (!response.ok) {
      const errorText = await response.text();
      await markIntegrationError(
        this.integrationId,
        `API Error ${response.status}: ${errorText}`,
        this.provider,
      );
      throw new Error(`API request failed: ${response.status} ${errorText}`);
    }

    return response.json();
  }

  /**
   * Store tokens after successful OAuth exchange
   */
  protected async handleTokenResponse(
    tokenResponse: TokenResponse,
  ): Promise<void> {
    await storeTokens(
      this.integrationId,
      tokenResponse.access_token,
      tokenResponse.refresh_token,
      tokenResponse.expires_in,
      this.provider,
    );
  }

  /**
   * Log a sync operation
   */
  protected async logSyncResult(
    syncType: "CLIENTS" | "JOBS" | "FULL",
    processed: number,
    failed: number = 0,
    error?: string,
  ): Promise<void> {
    const status = error ? "FAILED" : failed > 0 ? "PARTIAL" : "SUCCESS";
    await logSync(
      this.integrationId,
      syncType,
      status,
      processed,
      failed,
      error,
      this.provider,
    );
  }

  /**
   * Sync clients - with mock data support for development mode
   */
  async syncClients(): Promise<number> {
    await assertOAuthIntegration(this.integrationId, this.provider);
    if (isIntegrationDevMode()) {
      return this.syncMockClients();
    }

    const clients = await this.fetchClients();
    let processed = 0;

    for (const client of clients) {
      await prisma.externalClient.upsert({
        where: {
          integrationId_externalId: {
            integrationId: this.integrationId,
            externalId: client.externalId,
          },
        },
        create: {
          integrationId: this.integrationId,
          externalId: client.externalId,
          name: client.name,
          email: client.email,
          phone: client.phone,
          address: client.address,
          rawData: (client.rawData || {}) as any,
        },
        update: {
          name: client.name,
          email: client.email,
          phone: client.phone,
          address: client.address,
          rawData: (client.rawData || {}) as any,
          lastSyncedAt: new Date(),
        },
      });
      processed++;
    }

    await this.logSyncResult("CLIENTS", processed);
    return processed;
  }

  /**
   * Sync jobs - with mock data support for development mode
   */
  async syncJobs(): Promise<number> {
    await assertOAuthIntegration(this.integrationId, this.provider);
    if (isIntegrationDevMode()) {
      return this.syncMockJobs();
    }

    const jobs = await this.fetchJobs();
    let processed = 0;

    for (const job of jobs) {
      await prisma.externalJob.upsert({
        where: {
          integrationId_externalId: {
            integrationId: this.integrationId,
            externalId: job.externalId,
          },
        },
        create: {
          integrationId: this.integrationId,
          externalId: job.externalId,
          title: job.title,
          status: job.status,
          clientExternalId: job.clientExternalId,
          address: job.address,
          description: job.description,
          rawData: (job.rawData || {}) as any,
        },
        update: {
          title: job.title,
          status: job.status,
          clientExternalId: job.clientExternalId ?? null,
          address: job.address,
          description: job.description,
          rawData: (job.rawData || {}) as any,
          lastSyncedAt: new Date(),
        },
      });
      processed++;
    }

    await this.logSyncResult("JOBS", processed);
    return processed;
  }

  /**
   * Sync mock clients for development mode
   */
  private async syncMockClients(): Promise<number> {
    let processed = 0;

    for (const client of MOCK_CLIENTS) {
      await prisma.externalClient.upsert({
        where: {
          integrationId_externalId: {
            integrationId: this.integrationId,
            externalId: client.externalId,
          },
        },
        create: {
          integrationId: this.integrationId,
          externalId: client.externalId,
          name: client.name,
          email: client.email,
          phone: client.phone,
          address: client.address,
          rawData: { mock: true, provider: this.provider },
        },
        update: {
          name: client.name,
          email: client.email,
          phone: client.phone,
          address: client.address,
          rawData: { mock: true, provider: this.provider },
          lastSyncedAt: new Date(),
        },
      });
      processed++;
    }

    await this.logSyncResult("CLIENTS", processed);
    return processed;
  }

  /**
   * Sync mock jobs for development mode
   */
  private async syncMockJobs(): Promise<number> {
    let processed = 0;

    for (const job of MOCK_JOBS) {
      await prisma.externalJob.upsert({
        where: {
          integrationId_externalId: {
            integrationId: this.integrationId,
            externalId: job.externalId,
          },
        },
        create: {
          integrationId: this.integrationId,
          externalId: job.externalId,
          title: job.title,
          status: job.status,
          clientExternalId: job.clientExternalId,
          address: job.address,
          description: job.description,
          rawData: { mock: true, provider: this.provider },
        },
        update: {
          title: job.title,
          status: job.status,
          clientExternalId: job.clientExternalId ?? null,
          address: job.address,
          description: job.description,
          rawData: { mock: true, provider: this.provider },
          lastSyncedAt: new Date(),
        },
      });
      processed++;
    }

    await this.logSyncResult("JOBS", processed);
    return processed;
  }
}

/**
 * Get provider client ID from environment (or mock in dev mode)
 */
export function getClientId(provider: IntegrationProvider): string {
  if (isIntegrationDevMode()) {
    const mockCreds =
      MOCK_CREDENTIALS[provider as keyof typeof MOCK_CREDENTIALS];
    if ("clientId" in mockCreds) {
      return mockCreds.clientId;
    }
    if ("apiKey" in mockCreds) {
      return mockCreds.apiKey;
    }
  }

  const clientIds: Record<IntegrationProvider, string | undefined> = {
    XERO: process.env.XERO_CLIENT_ID,
    QUICKBOOKS: process.env.QUICKBOOKS_CLIENT_ID,
    MYOB: process.env.MYOB_CLIENT_ID,
    SERVICEM8: process.env.SERVICEM8_CLIENT_ID,
    ASCORA: process.env.ASCORA_CLIENT_ID,
    ZOHO: process.env.ZOHO_CLIENT_ID,
  };
  // hasOwn: a plain index would return Object.prototype members such as
  // "constructor" instead of treating them as unconfigured.
  const clientId = Object.hasOwn(clientIds, provider) ? clientIds[provider] : undefined;
  if (!clientId) {
    throw new Error(`${provider}_CLIENT_ID is not configured`);
  }
  return clientId;
}

/**
 * Get provider client secret from environment (or mock in dev mode)
 */
export function getClientSecret(provider: IntegrationProvider): string {
  if (isIntegrationDevMode()) {
    const mockCreds =
      MOCK_CREDENTIALS[provider as keyof typeof MOCK_CREDENTIALS];
    if ("clientSecret" in mockCreds) {
      return mockCreds.clientSecret;
    }
    if ("apiSecret" in mockCreds) {
      return mockCreds.apiSecret;
    }
  }

  const clientSecrets: Record<IntegrationProvider, string | undefined> = {
    XERO: process.env.XERO_CLIENT_SECRET,
    QUICKBOOKS: process.env.QUICKBOOKS_CLIENT_SECRET,
    MYOB: process.env.MYOB_CLIENT_SECRET,
    SERVICEM8: process.env.SERVICEM8_CLIENT_SECRET,
    ASCORA: process.env.ASCORA_CLIENT_SECRET,
    ZOHO: process.env.ZOHO_CLIENT_SECRET,
  };
  const clientSecret = Object.hasOwn(clientSecrets, provider)
    ? clientSecrets[provider]
    : undefined;
  if (!clientSecret) {
    throw new Error(`${provider}_CLIENT_SECRET is not configured`);
  }
  return clientSecret;
}
