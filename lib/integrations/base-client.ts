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
  changeCompany,
  companyOf,
  holdConnection,
  markGone,
  markStale,
  noteUnreadClients,
  newlyMissing,
  settleCompany,
} from "@/lib/integrations/synced-marks";
import { mayReplace, newConnection } from "./connection";
import { isOAuthIntegration } from "./identity";
import {
  InvalidOAuthIntegrationError,
  disconnectIntegration,
  encryptToken,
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

/** What the provider says beside the code when somebody comes back from it. */
export interface CallbackDetails {
  /** The QuickBooks company. */
  realmId?: string | null;
  /** Where the Zoho account is. */
  region?: string | null;
  /** The MYOB company file. */
  businessId?: string | null;
  /** When this sign-in was begun. Now, when nobody says. */
  askedAt?: Date;
}

type Tokens = Awaited<ReturnType<typeof getTokens>>;

/** Records left the list while it was read, so some may have been passed over. */
export class ListMovedError extends Error {}

/** The most a list has said it holds. Throws once it says less. */
export function atLeast(
  what: string,
  before: number | undefined,
  said: number | string | null | undefined,
): number | undefined {
  if (said === null || said === undefined) return before;
  const now = typeof said === "string" && /^\d+$/.test(said) ? Number(said) : said;
  if (typeof now !== "number" || !Number.isInteger(now) || now < 0) {
    throw new Error(`${what} list gave a count that is not a number of records`);
  }
  if (before !== undefined && now < before) {
    throw new ListMovedError(`${what} list kept changing while it was read. Sync again shortly`);
  }
  return now;
}

/** Reads a whole list again when it moved, a few times at most. */
export async function readWhole<T>(read: () => Promise<T>): Promise<T> {
  for (let again = 2; ; again--) {
    try {
      return await read();
    } catch (error) {
      if (!(error instanceof ListMovedError) || again === 0) throw error;
    }
  }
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
   * Exchanges the code for tokens and keeps them with whose they are, all at
   * once: until then it is still the connection it was.
   */
  abstract exchangeCodeForTokens(
    code: string,
    redirectUri: string,
    codeVerifier?: string,
    said?: CallbackDetails,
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

  /** `Integration.config` of the connection this works for. */
  private began: string | null | undefined;

  /** Works for this connection and no later one. Otherwise for the first it reads. */
  forConnection(config: string | null | undefined): this {
    if (this.began !== undefined && this.began !== (config ?? null)) {
      throw new ConnectionChangedError();
    }
    this.began = config ?? null;
    return this;
  }

  /** The tokens there are now, as long as it is still the same connection. */
  protected async tokens(): Promise<Tokens> {
    const tokens = await getTokens(this.integrationId, this.provider);
    this.forConnection(tokens.config);
    return tokens;
  }

  /** Notes a failure on the connection it happened on. */
  protected async noteError(message: string): Promise<void> {
    await markIntegrationError(this.integrationId, message, this.provider, {
      config: this.began,
    });
  }

  /** The connection as it is before somebody connects it. */
  protected async beforeConnecting(said?: CallbackDetails) {
    const askedAt = said?.askedAt ?? new Date();
    const row = await prisma.integration.findUnique({
      where: { id: this.integrationId },
      select: {
        provider: true,
        name: true,
        icon: true,
        config: true,
        tenantId: true,
        realmId: true,
        companyId: true,
        tokenExpiresAt: true,
        userId: true,
        workspaceId: true,
      },
    });
    if (!row || !isOAuthIntegration(row, this.provider)) throw new InvalidOAuthIntegrationError();
    return { ...row, askedAt };
  }

  /**
   * Keeps new credentials together with whose they are and when they came.
   * Refused when it was disconnected, or a later sign-in came back, since this
   * one was begun: see `mayReplace`.
   */
  protected async keepConnection(
    before: Awaited<ReturnType<BaseIntegrationClient["beforeConnecting"]>>,
    tokens: TokenResponse,
    owner: { tenantId?: string; realmId?: string; companyId?: string } = {},
  ): Promise<void> {
    if (typeof tokens.access_token !== "string" || !tokens.access_token.trim()) {
      throw new Error("Token exchange returned invalid credentials");
    }
    let config = "";
    await prisma.$transaction(async (tx) => {
      const now = await this.takeConnection(tx, before, owner.tenantId);
      // Once nothing of the connection before can be kept any more, so all it
      // brought in is from before this moment.
      config = newConnection(new Date(), before.askedAt);
      await tx.integration.updateMany({
        where: { id: this.integrationId },
        data: {
          accessToken: encryptToken(tokens.access_token),
          refreshToken: tokens.refresh_token ? encryptToken(tokens.refresh_token) : null,
          tokenExpiresAt: tokens.expires_in
            ? new Date(Date.now() + tokens.expires_in * 1000)
            : null,
          ...owner,
          status: "CONNECTED",
          syncError: null,
          config,
        },
      });
      await changeCompany(
        tx,
        { id: this.integrationId, provider: this.provider },
        companyOf(now),
        companyOf({ ...now, ...owner }),
      );
    }, TX);
    this.began = config;
  }

  /**
   * Takes hold of the connection there is, to put another in its place. What
   * was still being kept for it is in by then. `tenantId` is refused when it
   * was picked for being the company before, and that is another one by now.
   */
  private async takeConnection(
    tx: Prisma.TransactionClient,
    before: Awaited<ReturnType<BaseIntegrationClient["beforeConnecting"]>>,
    tenantId?: string,
  ) {
    // Each time round somebody else has just changed it.
    for (let tries = 0; tries < 5; tries++) {
      const now = await tx.integration.findUnique({
        where: { id: this.integrationId },
        select: {
          provider: true,
          config: true,
          tenantId: true,
          realmId: true,
          companyId: true,
          userId: true,
          workspaceId: true,
        },
      });
      if (!now || !mayReplace(now.config, before.askedAt)) break;
      if (now.userId !== before.userId || now.workspaceId !== before.workspaceId) break;
      if (tenantId && tenantId === before.tenantId && now.tenantId !== before.tenantId) break;
      const { count } = await tx.integration.updateMany({
        where: { id: this.integrationId, config: now.config, tenantId: now.tenantId },
        data: { syncError: null },
      });
      if (count > 0) return now;
    }
    throw new ConnectionChangedError();
  }

  /**
   * Renews the tokens. What comes back is only for the connection, and the
   * token, it was asked with. Another request may have renewed it meanwhile,
   * and then theirs are the ones to use. `endsIt` is for a provider whose
   * refusal means somebody must connect again.
   */
  protected async renew(
    ask: (refreshToken: string) => Promise<Response>,
    endsIt = true,
  ): Promise<void> {
    const tokens = await this.tokens();
    if (!tokens.refreshToken) {
      throw new Error("No refresh token available");
    }
    const response = await ask(tokens.refreshToken);
    if (!response.ok) {
      const error = await response.text();
      // RA-1308 — 400 invalid_grant / 401 / 403 means the refresh token is
      // permanently dead (user revoked app, reauth needed). DISCONNECT so the
      // UI can prompt reconnect. Other failures (5xx, network) stay in ERROR
      // so retry can recover.
      const isTerminal =
        response.status === 401 ||
        response.status === 403 ||
        (response.status === 400 && /invalid_grant/i.test(error));
      return this.renewalFailed(
        tokens,
        new Error(`Token refresh failed: ${error}`),
        endsIt && isTerminal,
      );
    }
    await this.keepRenewed(tokens, await response.json());
  }

  private async renewedMeanwhile(asked: Tokens): Promise<boolean> {
    const now = await this.tokens();
    return now.accessToken !== null && now.sealed !== asked.sealed;
  }

  /** Throws `error`, unless another request has renewed them. */
  protected async renewalFailed(asked: Tokens, error: Error, isTerminal: boolean): Promise<void> {
    if (await this.renewedMeanwhile(asked)) return;
    const held = { config: asked.config, sealed: asked.sealed };
    if (isTerminal) {
      await disconnectIntegration(this.integrationId, this.provider, { held });
    } else {
      await markIntegrationError(this.integrationId, error.message, this.provider, held);
    }
    throw error;
  }

  protected async keepRenewed(
    asked: Tokens,
    answer: TokenResponse,
    tenantId?: string,
  ): Promise<void> {
    if (typeof answer?.access_token !== "string" || !answer.access_token.trim()) {
      throw new Error("Token refresh returned invalid credentials");
    }
    try {
      await storeTokens(
        this.integrationId,
        answer.access_token,
        answer.refresh_token || asked.refreshToken || undefined,
        answer.expires_in,
        this.provider,
        { renews: { config: asked.config, sealed: asked.sealed }, tenantId },
      );
    } catch (error) {
      if (error instanceof ConnectionChangedError && (await this.renewedMeanwhile(asked))) return;
      throw error;
    }
  }

  /**
   * Make an authenticated API request
   */
  protected async makeRequest<T>(
    endpoint: string,
    options: RequestInit = {},
  ): Promise<T> {
    const tokens = await this.tokens();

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
      const newTokens = await this.tokens();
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
      await this.noteError(`API Error ${response.status}: ${errorText}`);
      throw new Error(`API request failed: ${response.status} ${errorText}`);
    }

    return response.json();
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
      { config: this.began },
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
    let readFrom = new Date();
    try {
      const owner = await syncOwner(this.integrationId);
      // The same one for clients and jobs, or nothing of the second.
      this.forConnection(owner.config);
      await prisma.$transaction(async (tx) => {
        await holdConnection(tx, this.integrationId, owner, true);
        await settleCompany(tx, this.integrationId, owner.company);
        // No two begin at the same moment, so one of them is always the later:
        // the connection is held until the moment has passed.
        readFrom = new Date();
        await new Promise((resolve) => setTimeout(resolve, 2));
      }, TX);
      const records = await this.readUntilSure(fetchAll, covers, readFrom);
      kept = await save(records, readFrom, owner);
      const { saved, failed, error } = kept;
      await prisma.$transaction(async (tx) => {
        await holdConnection(tx, this.integrationId, owner, true);
        await stopIfSuperseded(tx, this.integrationId, syncType, readFrom);
        for (const { table } of covers) {
          await markStale(tx, table, this.integrationId, failed, readFrom);
          if (kind === "clients") {
            const source = { integrationId: this.integrationId, company: owner.company };
            await noteUnreadClients(tx, source, failed, readFrom);
          }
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
      if (error instanceof SupersededError) {
        this.unsaved[kind] = error.unsaved;
        return kept.saved;
      }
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
   * The whole list. A provider gives it in pages, and counts places: one taken
   * off while it is read moves the rest up, and one is passed over although the
   * number of records agrees. So what is here and was not listed is looked for
   * in another reading, until one brings none of it back.
   */
  private async readUntilSure<T extends { externalId: string }>(
    fetchAll: () => Promise<T[]>,
    covers: Array<{ table: "clients" | "jobs"; kinds?: string[] }>,
    readFrom: Date,
  ): Promise<T[]> {
    // One listed twice is one record, and is counted as one.
    const records = new Map<string, T>();
    let missing: Set<string> | null = null;
    for (let reads = 0; reads < 4; reads++) {
      for (const record of await fetchAll()) {
        if (typeof record.externalId !== "string" || !record.externalId.trim()) {
          throw new Error(`${this.config.name} gave a record without its number. Nothing was saved`);
        }
        records.set(record.externalId, record);
      }
      const still = await newlyMissing(
        prisma,
        covers,
        this.integrationId,
        [...records.keys()],
        readFrom,
      );
      if (still.size === 0 || (missing !== null && still.size === missing.size)) {
        return [...records.values()];
      }
      missing = still;
    }
    throw new ListMovedError(
      `${this.config.name} list kept changing while it was read. Sync again shortly`,
    );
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
