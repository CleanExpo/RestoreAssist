/**
 * Base Integration Client
 * Abstract class that all provider clients extend
 */

import {
  TX,
  saveSyncedClients,
  saveSyncedJobs,
  stopIfSuperseded,
  syncOwner,
  type Saved,
  type SyncOwner,
} from "@/lib/integrations/save-synced";
import {
  ConnectionChangedError,
  SupersededError,
  SyncStoppedError,
  holdConnection,
  markGone,
  markStale,
  settleCompany,
} from "@/lib/integrations/synced-marks";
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
import type { Prisma } from "@prisma/client";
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
   * Log a sync operation. With `tx` it is noted together with what it did, or
   * not at all.
   */
  protected async logSyncResult(
    syncType: "CLIENTS" | "JOBS" | "FULL",
    processed: number,
    failed: number = 0,
    error?: string,
    startedAt?: Date,
    tx?: Prisma.TransactionClient,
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
      startedAt,
      tx,
    );
  }

  private unsaved = { clients: 0, jobs: 0 };

  /** Records of the last run that could not be kept, for whoever started it. */
  get notSaved(): number {
    return this.unsaved.clients + this.unsaved.jobs;
  }

  /**
   * Reads a whole list, keeps it, then says how that went. Success is noted
   * only once the records are saved, and records the other system no longer
   * has are noted only when the list was read to its end. Each step ends when
   * the connection has changed meanwhile, or a later sync has been.
   * `covers` are the tables the list speaks for, and the kinds of id in them.
   */
  protected async syncList<T extends { externalId: string }>(
    kind: "clients" | "jobs",
    fetchAll: () => Promise<T[]>,
    save: (records: T[], readFrom: Date, owner: SyncOwner) => Promise<Saved>,
    covers: Array<{ table: "clients" | "jobs"; kinds?: string[] }> = [{ table: kind }],
  ): Promise<number> {
    const syncType = kind === "clients" ? "CLIENTS" : "JOBS";
    let kept: Saved = { saved: 0, failed: [] };
    this.unsaved[kind] = 0;
    const readFrom = new Date();
    try {
      const owner = await syncOwner(this.integrationId);
      await prisma.$transaction(async (tx) => {
        await holdConnection(tx, this.integrationId, owner, true);
        await settleCompany(tx, this.integrationId, owner.company);
      }, TX);
      // One listed twice is one record, and is counted as one.
      const records = [
        ...new Map((await fetchAll()).map((record) => [record.externalId, record])).values(),
      ];
      kept = await save(records, readFrom, owner);
      const { saved, failed, error } = kept;
      await prisma.$transaction(async (tx) => {
        await holdConnection(tx, this.integrationId, owner, true);
        await stopIfSuperseded(tx, this.integrationId, syncType, readFrom);
        for (const { table } of covers) {
          await markStale(tx, table, this.integrationId, failed, readFrom);
        }
        // Not one could be kept, so it is not the records, and nothing is known
        // to be gone.
        if (saved === 0 && failed.length > 0) return;
        const listed = records.map((record) => record.externalId);
        for (const { table, kinds } of covers) {
          await markGone(tx, table, this.integrationId, listed, readFrom, kinds);
        }
        await this.logSyncResult(syncType, saved, failed.length, undefined, readFrom, tx);
      }, TX);
      if (saved === 0 && failed.length > 0) throw error;
      this.unsaved[kind] = failed.length;
      return saved;
    } catch (error) {
      if (error instanceof SyncStoppedError && error.kept) kept = error.kept;
      // The later one says how the list is. This one is not a failure.
      if (error instanceof SupersededError) return kept.saved;
      // Nothing is noted on a connection this sync is not for.
      if (error instanceof ConnectionChangedError) throw error;
      await this.logSyncResult(
        syncType,
        kept.saved,
        kept.failed.length,
        error instanceof Error ? error.message : String(error),
        readFrom,
      );
      throw error;
    }
  }

  /**
   * Sync clients - with mock data support for development mode
   */
  async syncClients(): Promise<number> {
    await assertOAuthIntegration(this.integrationId, this.provider);
    return this.syncList(
      "clients",
      async () => (isIntegrationDevMode() ? this.mocked(MOCK_CLIENTS) : this.fetchClients()),
      (clients, readFrom, owner) =>
        saveSyncedClients(this.integrationId, owner, clients, readFrom),
    );
  }

  /**
   * Sync jobs - with mock data support for development mode
   */
  async syncJobs(): Promise<number> {
    await assertOAuthIntegration(this.integrationId, this.provider);
    return this.syncList(
      "jobs",
      async () => (isIntegrationDevMode() ? this.mocked(MOCK_JOBS) : this.fetchJobs()),
      (jobs, readFrom, owner) => saveSyncedJobs(this.integrationId, owner, jobs, readFrom),
    );
  }

  private mocked<T extends object>(records: T[]) {
    return records.map((record) => ({
      ...record,
      rawData: { mock: true, provider: this.provider },
    }));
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
