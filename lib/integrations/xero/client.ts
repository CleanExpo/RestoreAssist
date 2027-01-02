/**
 * Xero Integration Client
 * OAuth 2.0 with PKCE support
 */

import type { Prisma } from "@prisma/client";
import {
  saveEach,
  saveSyncedClient,
  saveSyncedJob,
  stopIfSuperseded,
  type ListType,
  type Saved,
  type SyncOwner,
} from "@/lib/integrations/save-synced";
import {
  ConnectionChangedError,
  SyncStoppedError,
  changeCompany,
  companyOf,
  holdConnection,
} from "@/lib/integrations/synced-marks";
import { mayReplace, newConnection } from "../connection";
import {
  BaseIntegrationClient,
  atLeast,
  readWhole,
  type ExternalClientData,
  type ExternalJobData,
  type CallbackDetails,
  type TokenResponse,
  getClientId,
  getClientSecret,
} from "../base-client";
import {
  assertOAuthIntegration,
} from "../oauth-handler";
import { prisma } from "@/lib/prisma";
import { encrypt } from "@/lib/credential-vault";
import { readXeroBinding, readReadyXeroBinding, updateXeroBinding, type XeroBindingExpectation, type XeroBinding, sameXeroGrant } from "@/lib/services/xero/binding";
import { getOAuthReadiness, isOAuthIntegration } from "../identity";
import { isXeroTimeoutError } from "./upstream-errors";
import { XERO_REQUEST_TIMEOUT_MS } from "./request-timeout";

/** Modest page size so each Xero call finishes inside the 15s AbortSignal budget. */
const XERO_PAGE_SIZE = 100;

/**
 * High-volume Xero orgs reject `where` on Contacts/Invoices (Error 9191919).
 * Prefer unfiltered pagination + client-side filters for reliability.
 */
export function isCustomerContact(contact: {
  IsCustomer?: boolean;
  Name?: string;
}): boolean {
  if (!contact.IsCustomer) return false;
  // Skip nameless stubs that sometimes appear in summary listings.
  return Boolean(contact.Name?.trim());
}

export function isSalesInvoice(invoice: { Type?: string }): boolean {
  return invoice.Type === "ACCREC";
}

/** A record's number. Without one it cannot be told from another, or counted. */
function xeroId(id: unknown): string {
  if (typeof id !== "string" || !id.trim()) throw new Error("Xero list had a record without its number");
  return id;
}

/** What a refused binding means: another connection by now, or none to use. */
function refusal({ reason, detail }: { reason: string; detail?: string }): Error {
  return reason === "BINDING_CHANGED"
    ? new ConnectionChangedError()
    : new Error(detail ?? "Xero is not connected");
}

interface XeroPagination {
  page?: number;
  pageSize?: number;
  pageCount?: number;
  itemCount?: number;
}

interface XeroContact {
  ContactID: string;
  ContactStatus: string;
  Name: string;
  FirstName?: string;
  LastName?: string;
  EmailAddress?: string;
  Phones?: Array<{
    PhoneType: string;
    PhoneNumber?: string;
    PhoneAreaCode?: string;
    PhoneCountryCode?: string;
  }>;
  Addresses?: Array<{
    AddressType: string;
    AddressLine1?: string;
    AddressLine2?: string;
    City?: string;
    Region?: string;
    PostalCode?: string;
    Country?: string;
  }>;
  IsCustomer: boolean;
  IsSupplier: boolean;
}

interface XeroInvoice {
  InvoiceID: string;
  InvoiceNumber: string;
  Type: string;
  Status: string;
  Contact?: {
    ContactID: string;
    Name: string;
  };
  LineItems?: Array<{
    Description?: string;
  }>;
  Reference?: string;
  Total?: number;
  DateString?: string;
}

interface XeroContactsResponse {
  Contacts: XeroContact[];
  pagination?: XeroPagination;
}

interface XeroInvoicesResponse {
  Invoices: XeroInvoice[];
  pagination?: XeroPagination;
}

interface XeroTenantConnection {
  id: string;
  tenantId: string;
  tenantName: string;
  tenantType: string;
}

export class XeroClient extends BaseIntegrationClient {
  private tenantId: string | null = null;
  private binding: XeroBinding | null = null;

  constructor(integrationId: string, tenantId?: string) {
    super(integrationId, "XERO");
    this.tenantId = tenantId || null;
  }

  /**
   * Get Xero OAuth authorization URL with PKCE
   */
  getAuthUrl(
    redirectUri: string,
    state: string,
    codeChallenge?: string,
  ): string {
    const clientId = getClientId("XERO");
    const params = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      state,
      scope: this.config.scopes.join(" "),
    });

    if (codeChallenge) {
      params.set("code_challenge", codeChallenge);
      params.set("code_challenge_method", "S256");
    }

    return `${this.config.authUrl}?${params.toString()}`;
  }

  /**
   * Exchange authorization code for tokens
   */
  async exchangeCodeForTokens(
    code: string,
    redirectUri: string,
    codeVerifier?: string,
    said?: CallbackDetails,
  ): Promise<TokenResponse> {
    const askedAt = said?.askedAt ?? new Date();
    const original = await readXeroBinding(this.integrationId);
    if (!original.ok) throw refusal(original);
    const clientId = getClientId("XERO");
    const clientSecret = getClientSecret("XERO");

    const body: Record<string, string> = {
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      redirect_uri: redirectUri,
    };

    if (codeVerifier) {
      body.code_verifier = codeVerifier;
    }

    const response = await fetch(this.config.tokenUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
      },
      body: new URLSearchParams(body),
    });

    if (!response.ok) {
      throw new Error(`Xero token exchange failed (${response.status})`);
    }

    const tokenResponse: TokenResponse = await response.json();
    let tenantId: string;
    try {
      if (typeof tokenResponse.access_token !== "string" || !tokenResponse.access_token.trim()) {
        throw new Error("Xero token exchange returned invalid credentials");
      }
      tenantId = await this.discoverTenant(tokenResponse.access_token, original.data.tenantId);
    } catch (error) {
      // A connection that works is not ended by a sign-in that did not.
      const working =
        original.data.accessToken !== null && getOAuthReadiness(original.data, "XERO").ready;
      if (!working && mayReplace(original.data.config, askedAt)) {
        await updateXeroBinding(original.data, {
          status: "ERROR",
          syncError: error instanceof Error ? error.message : "Xero organisation lookup failed",
        });
      }
      throw error;
    }
    // The grant, whose it is and whose the records here are, or none of it.
    const binding = await prisma.$transaction(async tx => {
      const before = await this.takeBinding(tx, original.data, askedAt, tenantId);
      // Nothing of the connection before can be kept from here on, so all it
      // brought in is from before this moment.
      const committed = await updateXeroBinding(before, {
        accessToken: encrypt(tokenResponse.access_token),
        refreshToken: tokenResponse.refresh_token ? encrypt(tokenResponse.refresh_token) : null,
        tokenExpiresAt: tokenResponse.expires_in ? new Date(Date.now() + tokenResponse.expires_in * 1000) : null,
        tenantId, status: "CONNECTED", syncError: null, config: newConnection(new Date(), askedAt),
      }, tx);
      if (!committed.ok) throw refusal(committed);
      await changeCompany(tx, before, companyOf(before), companyOf(committed.data));
      return committed.data;
    }, { timeout: 15_000 });
    this.tenantId = tenantId;
    this.binding = binding;
    return tokenResponse;
  }

  /** As `takeConnection` does for the others, of the whole Xero binding. */
  private async takeBinding(
    tx: Prisma.TransactionClient,
    original: XeroBinding,
    askedAt: Date,
    tenantId: string,
  ): Promise<XeroBinding> {
    for (let tries = 0; tries < 5; tries++) {
      const now = await readXeroBinding(this.integrationId, {}, tx);
      if (!now.ok) throw refusal(now);
      if (!mayReplace(now.data.config, askedAt)) break;
      if (now.data.userId !== original.userId || now.data.workspaceId !== original.workspaceId) break;
      if (tenantId === original.tenantId && now.data.tenantId !== original.tenantId) break;
      const claimed = await updateXeroBinding(now.data, {}, tx);
      if (claimed.ok) return claimed.data;
    }
    throw new ConnectionChangedError();
  }

  /** Discover using only the in-memory grant that will be committed with it. */
  private async discoverTenant(accessToken: string, previousTenantId: string | null): Promise<string> {
    const response = await fetch("https://api.xero.com/connections", {
      headers: {
        Authorization: `Bearer ${accessToken}`,
      },
      signal: AbortSignal.timeout(XERO_REQUEST_TIMEOUT_MS),
    }).catch(() => { throw new Error("Xero organisation lookup was interrupted. Try connecting again."); });
    if (!response.ok) {
      throw new Error(`Xero organisation lookup failed (${response.status}). Try connecting again.`);
    }
    const connections: unknown = await response.json().catch(() => {
      throw new Error("Xero organisation lookup returned an invalid connection list");
    });
    if (!Array.isArray(connections) || connections.some(connection =>
      !connection || typeof connection.tenantId !== "string" || !connection.tenantId.trim())) {
      throw new Error("Xero organisation lookup returned an invalid connection list");
    }
    const tenantIds = [...new Set((connections as XeroTenantConnection[]).map(connection => connection.tenantId))];
    const selected = previousTenantId
      ? tenantIds.includes(previousTenantId) ? previousTenantId : null
      : tenantIds.length === 1 ? tenantIds[0] : null;
    if (!selected) {
      throw new Error(previousTenantId
        ? "The previously connected Xero organisation is no longer authorised. Select the intended organisation before reconnecting."
        : tenantIds.length === 0
        ? "No Xero organisation is authorised for this connection. Connect Xero and select an organisation."
        : "Multiple Xero organisations are authorised. Connect Xero with one organisation or retain the existing authorised organisation.");
    }
    return selected;
  }

  /**
   * Refresh access token
   */
  async refreshAccessToken(expected: XeroBindingExpectation = {}): Promise<void> {
    if (this.tenantId && expected.expectedTenantId !== undefined && expected.expectedTenantId !== this.tenantId) {
      throw new ConnectionChangedError();
    }
    const current = await readReadyXeroBinding(this.integrationId, { ...expected, ...(this.tenantId ? { expectedTenantId: this.tenantId } : {}) });
    if (!current.ok) throw refusal(current);
    const { binding, refreshToken } = current.data;
    if (this.binding && !sameXeroGrant(this.binding, binding)) throw new ConnectionChangedError();
    if (!refreshToken) {
      throw new Error("No refresh token available");
    }

    const clientId = getClientId("XERO");
    // getClientSecret throws "XERO_CLIENT_SECRET is not configured" — mapped
    // to a clear 400 by mapXeroUpstreamError (refresh cannot succeed without it).
    const clientSecret = getClientSecret("XERO");

    let response: Response;
    try {
      response = await fetch(this.config.tokenUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
        },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
        }),
        signal: AbortSignal.timeout(XERO_REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      if (isXeroTimeoutError(err)) {
        const timeoutErr = new Error(
          `Xero token refresh timed out after ${XERO_REQUEST_TIMEOUT_MS}ms`,
        );
        timeoutErr.name = "TimeoutError";
        (timeoutErr as { status?: number }).status = 504;
        throw timeoutErr;
      }
      throw err;
    }

    if (!response.ok) {
      const error = await response.text();
      // RA-6942 — 400 invalid_grant / 401 / 403 means the refresh token is
      // permanently dead (user revoked app, reauth needed). DISCONNECT so the
      // UI can prompt reconnect. Other failures (5xx, network) stay in ERROR
      // so retry can recover.
      const isTerminal =
        response.status === 401 ||
        response.status === 403 ||
        (response.status === 400 && /invalid_grant/i.test(error));
      const message = `Xero token refresh failed (${response.status}); ${isTerminal ? "reconnect required" : "try again"}`;
      await updateXeroBinding(binding, isTerminal ? {
        status: "DISCONNECTED", accessToken: null, refreshToken: null,
        tokenExpiresAt: null, tenantId: null, syncError: message,
      } : { status: "ERROR", syncError: message });
      throw new Error(message);
    }

    const tokenResponse: TokenResponse = await response.json();
    if (typeof tokenResponse.access_token !== "string" || !tokenResponse.access_token.trim()) {
      throw new Error("Xero refresh returned invalid credentials");
    }
    const committed = await updateXeroBinding(binding, {
      accessToken: encrypt(tokenResponse.access_token),
      refreshToken: encrypt(tokenResponse.refresh_token || refreshToken),
      tokenExpiresAt: tokenResponse.expires_in ? new Date(Date.now() + tokenResponse.expires_in * 1000) : null,
      status: "CONNECTED", syncError: null,
    });
    if (!committed.ok) throw refusal(committed);
    this.binding = committed.data;
  }

  /**
   * Make Xero API request with tenant header
   */
  protected async makeRequest<T>(
    endpoint: string,
    options: RequestInit = {},
  ): Promise<T> {
    let current = await readReadyXeroBinding(this.integrationId, this.tenantId ? { expectedTenantId: this.tenantId } : {});
    if (!current.ok) throw refusal(current);
    const original = current.data.binding;
    if (this.binding && !sameXeroGrant(this.binding, original)) throw new ConnectionChangedError();
    this.binding = original;
    this.tenantId = current.data.tenantId;
    if (original.tokenExpiresAt && original.tokenExpiresAt.getTime() - Date.now() < 5 * 60 * 1000) {
      await this.refreshAccessToken({ expectedUserId: original.userId, expectedWorkspaceId: original.workspaceId });
      current = await readReadyXeroBinding(this.integrationId, {
        expectedTenantId: this.tenantId, expectedUserId: original.userId,
        expectedWorkspaceId: original.workspaceId,
      });
      if (!current.ok) throw refusal(current);
    }
    const { binding, accessToken, tenantId } = current.data;
    if (this.binding && !sameXeroGrant(this.binding, binding)) {
      throw new ConnectionChangedError();
    }
    this.binding = binding;

    const url = `${this.config.apiBaseUrl}${endpoint}`;
    const headers = new Headers(options.headers);
    headers.set("Authorization", `Bearer ${accessToken}`);
    headers.set("xero-tenant-id", tenantId);
    headers.set("Accept", "application/json");

    // RA-6942 — bound the outbound provider call so a hung connection cannot
    // stall the request indefinitely (mirrors the ABR lookup timeout pattern).
    let response: Response;
    try {
      response = await fetch(url, {
        ...options,
        headers,
        signal: AbortSignal.timeout(XERO_REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      if (isXeroTimeoutError(err)) {
        const timeoutErr = new Error(
          `Xero request timed out on ${endpoint} after ${XERO_REQUEST_TIMEOUT_MS}ms`,
        );
        timeoutErr.name = "TimeoutError";
        (timeoutErr as { status?: number }).status = 504;
        throw timeoutErr;
      }
      throw err;
    }

    if (!response.ok) {
      await updateXeroBinding(binding, { status: "ERROR", syncError: `Xero API request failed (${response.status})` });
      const apiErr = new Error(
        `Xero API request failed (${response.status})`,
      );
      (apiErr as { status?: number }).status = response.status;
      throw apiErr;
    }

    const payload = await response.json();
    await this.currentSyncBinding();
    return payload;
  }

  private async currentSyncBinding(db?: Pick<Prisma.TransactionClient, "integration">): Promise<XeroBinding> {
    if (!this.binding) throw new Error("Xero sync has no validated binding");
    const current = await readXeroBinding(this.integrationId, {}, db);
    // RA-8446: mid-sync readiness is getOAuthReadiness's answer, not a status list.
    if (!current.ok || !sameXeroGrant(this.binding, current.data) || !getOAuthReadiness(current.data, "XERO").ready) {
      throw new ConnectionChangedError();
    }
    return current.data;
  }

  protected async logSyncResult(syncType: "CLIENTS" | "JOBS" | "FULL", processed: number, failed = 0, error?: string, startedAt?: Date, tx?: Prisma.TransactionClient): Promise<void> {
    // Rejected stale clients must not annotate a replacement connection.
    let current: XeroBinding;
    try { current = await this.currentSyncBinding(tx); } catch (changed) { if (tx) throw changed; return; }
    const logged = await updateXeroBinding(current, { lastSyncAt: new Date(), syncError: error || null }, tx);
    if (!logged.ok) { if (tx) throw refusal(logged); return; }
    this.binding = logged.data;
    await (tx ?? prisma).integrationSyncLog.create({ select: { id: true }, data: {
      integrationId: this.integrationId, syncType, ...(startedAt ? { startedAt } : {}),
      status: error ? "FAILED" : failed > 0 ? "PARTIAL" : "SUCCESS",
      recordsProcessed: processed, recordsFailed: failed, errorMessage: error, completedAt: new Date(),
    } });
  }

  /** Own the lifecycle so only this run's grant can receive terminal status. */
  async syncWithLifecycle(options: { syncClients: boolean; syncJobs: boolean }, expected: XeroBindingExpectation) {
    const ready = await readReadyXeroBinding(this.integrationId, expected);
    if (!ready.ok) throw refusal(ready);
    const started = await updateXeroBinding(ready.data.binding, { status: "SYNCING", syncError: null });
    if (!started.ok) throw refusal(started);
    this.binding = started.data;
    this.tenantId = started.data.tenantId;
    try {
      const clientsCount = options.syncClients ? await this.syncClients() : 0;
      const jobsCount = options.syncJobs ? await this.syncJobs() : 0;
      const finished = await updateXeroBinding(await this.currentSyncBinding(), { status: "CONNECTED", syncError: null, lastSyncAt: new Date() });
      if (!finished.ok) throw refusal(finished);
      this.binding = finished.data;
      return { clientsCount, jobsCount };
    } catch (error) {
      try {
        await updateXeroBinding(await this.currentSyncBinding(), { status: "ERROR", syncError: "Xero sync failed; retry or reconnect" });
      } catch { /* The replacement connection belongs to another operation. */ }
      throw error;
    }
  }

  /**
   * Fetch contacts from Xero (paginated, summaryOnly — Ascora-style page budget).
   *
   * Do NOT send `where=IsCustomer==true`: high-volume orgs reject Contact
   * where-filters with HighVolumeFilterUnavailableApiException (9191919).
   * Paginate unfiltered and keep customers client-side.
   */
  async fetchClients(): Promise<ExternalClientData[]> {
    await assertOAuthIntegration(this.integrationId, this.provider);
    return readWhole(() => this.readClients());
  }

  private async readClients(): Promise<ExternalClientData[]> {
    const seen = new Map<string, XeroContact>();
    const said: XeroPagination = {};
    let page = 1;
    let hasMore = true;

    while (hasMore) {
      // No `where` — see HighVolumeFilterUnavailableApiException (9191919).
      // summaryOnly keeps each page inside the 15s AbortSignal budget;
      // pageSize=100 mirrors the Ascora sync page-size fix.
      const response = await this.makeRequest<XeroContactsResponse>(
        `/Contacts?summaryOnly=true&page=${page}&pageSize=${XERO_PAGE_SIZE}`,
      );

      if (!response || !Array.isArray(response.Contacts)) {
        throw new Error("Invalid Xero contacts response: Contacts must be an array");
      }
      const contacts = response.Contacts;
      const before = seen.size;
      // One that moved a page while we read is listed twice, and the later is
      // how it is now: it may have stopped being, or become, one of ours.
      for (const contact of contacts) seen.set(xeroId(contact.ContactID), contact);

      hasMore = this.hasMoreXeroPages(
        response.pagination,
        said,
        { listed: contacts.length, added: seen.size - before, read: seen.size },
        page,
      );
      page++;
    }

    return [...seen.values()].filter(isCustomerContact).map((contact) => ({
      externalId: contact.ContactID,
      name: contact.Name,
      email: contact.EmailAddress || undefined,
      phone: this.getPhoneNumber(contact),
      address: this.formatAddress(contact),
      rawData: contact as unknown as Record<string, unknown>,
    }));
  }

  /**
   * Fetch invoices as jobs from Xero (paginated, summaryOnly).
   * Note: Xero doesn't have native jobs, so we use ACCREC invoices.
   *
   * Do NOT send `where=Type=="ACCREC"`: the same high-volume filter rejection
   * (9191919) that hits Contacts can apply to Invoices. Filter ACCREC locally.
   *
   * Do NOT send `order=DateString` with `summaryOnly=true`: Xero returns 400
   * ("Ordering by DateString is unavailable on this endpoint when using the
   * summaryOnly flag"). Paginate unfiltered without order.
   */
  async fetchJobs(): Promise<ExternalJobData[]> {
    await assertOAuthIntegration(this.integrationId, this.provider);
    return readWhole(() => this.readJobs());
  }

  private async readJobs(): Promise<ExternalJobData[]> {
    const seen = new Map<string, XeroInvoice>();
    const said: XeroPagination = {};
    let page = 1;
    let hasMore = true;

    while (hasMore) {
      const response = await this.makeRequest<XeroInvoicesResponse>(
        `/Invoices?summaryOnly=true&page=${page}&pageSize=${XERO_PAGE_SIZE}`,
      );

      if (!response || !Array.isArray(response.Invoices)) {
        throw new Error("Invalid Xero invoices response: Invoices must be an array");
      }
      const invoices = response.Invoices;
      const before = seen.size;
      // One that moved a page while we read is listed twice, and the later is
      // how it is now: it may have stopped being, or become, one of ours.
      for (const invoice of invoices) seen.set(xeroId(invoice.InvoiceID), invoice);

      hasMore = this.hasMoreXeroPages(
        response.pagination,
        said,
        { listed: invoices.length, added: seen.size - before, read: seen.size },
        page,
      );
      page++;
    }

    return [...seen.values()].filter(isSalesInvoice).map((invoice) => ({
      externalId: invoice.InvoiceID,
      title: invoice.InvoiceNumber || `Invoice ${invoice.InvoiceID.slice(0, 8)}`,
      status: this.mapInvoiceStatus(invoice.Status),
      clientExternalId: invoice.Contact?.ContactID,
      description: invoice.Reference || invoice.LineItems?.[0]?.Description,
      rawData: invoice as unknown as Record<string, unknown>,
    }));
  }

  /**
   * Whether there is another page. Prefers pagination.pageCount; else stops on
   * a short page. Throws when what came is not the page asked for, or the list
   * ends with fewer records than it said: part of it must not pass for all.
   */
  private hasMoreXeroPages(
    pagination: XeroPagination | undefined,
    /** What earlier pages said of the whole list. */
    said: XeroPagination,
    { listed, added, read }: { listed: number; added: number; read: number },
    page: number,
  ): boolean {
    if (pagination?.page != null && pagination.page !== page) {
      throw new Error(`Xero gave page ${pagination.page} of the list for page ${page}`);
    }
    const promised = said.pageCount != null && page > 1;
    said.pageCount = atLeast("Xero", said.pageCount, pagination?.pageCount);
    said.itemCount = atLeast("Xero", said.itemCount, pagination?.itemCount);
    const more =
      said.pageCount != null ? page < said.pageCount : listed >= XERO_PAGE_SIZE;
    // With no count of pages, an empty one after a full one is the end.
    if (added === 0 && (more || promised || (page > 1 && listed > 0))) {
      throw new Error(`Xero list did not move past page ${page}`);
    }
    if (!more && said.itemCount != null && read < said.itemCount) {
      throw new Error(`Xero list gave ${read} of ${said.itemCount} records`);
    }
    return more;
  }

  /**
   * Sync clients to database
   */
  async syncClients(): Promise<number> {
    return this.syncList("clients", () => this.fetchClients(), (clients, readFrom, owner) =>
      this.saveInBatches(clients, owner, { type: "CLIENTS", readFrom }, (tx, client) =>
        saveSyncedClient(tx, this.integrationId, owner, client, readFrom),
      ),
    );
  }

  /**
   * Sync jobs (invoices) to database
   */
  async syncJobs(): Promise<number> {
    return this.syncList("jobs", () => this.fetchJobs(), (jobs, readFrom, owner) =>
      this.saveInBatches(jobs, owner, { type: "JOBS", readFrom }, (tx, job) =>
        saveSyncedJob(tx, this.integrationId, owner, job, readFrom),
      ),
    );
  }

  /**
   * A hundred at a time, each time checking the connection is still this one.
   * When a hundred cannot be kept together they are tried one by one, so a
   * record that cannot be kept does not take the others with it.
   */
  private async saveInBatches<T extends { externalId: string }>(
    records: T[],
    owner: SyncOwner,
    list: { type: ListType; readFrom: Date },
    save: (tx: Prisma.TransactionClient, record: T) => Promise<boolean>,
  ): Promise<Saved> {
    const saveBatch = async (batch: T[]) => {
      const original = await this.currentSyncBinding();
      return prisma.$transaction(async tx => {
        const claimed = await updateXeroBinding(original, {}, tx);
        if (!claimed.ok) throw refusal(claimed);
        await holdConnection(tx, this.integrationId, owner);
        await stopIfSuperseded(tx, this.integrationId, list.type, list.readFrom);
        let saved = 0;
        for (const record of batch) if (await save(tx, record)) saved++;
        return { saved, binding: claimed.data };
      }, { timeout: 15_000 });
    };
    const sum: Saved = { saved: 0, failed: [] };
    // In one order everywhere, so two at once never wait for each other.
    const ordered = [...records].sort((a, b) => (a.externalId < b.externalId ? -1 : 1));
    for (let offset = 0; offset < ordered.length; offset += 100) {
      const batch = ordered.slice(offset, offset + 100);
      try {
        const done = await saveBatch(batch);
        this.binding = done.binding;
        sum.saved += done.saved;
      } catch (error) {
        if (error instanceof SyncStoppedError) {
          error.kept = sum;
          throw error;
        }
        // Stops here when it was the connection that changed.
        await this.currentSyncBinding();
        const each = await saveEach(batch, async (record) => {
          const done = await saveBatch([record]);
          this.binding = done.binding;
          return done.saved > 0;
        });
        sum.saved += each.saved;
        sum.failed.push(...each.failed);
        sum.error ??= each.error;
      }
    }
    return sum;
  }

  private getPhoneNumber(contact: XeroContact): string | undefined {
    // Xero lists every kind, the empty ones too.
    const phone = contact.Phones?.find(
      (p) => (p.PhoneType === "DEFAULT" || p.PhoneType === "MOBILE") && p.PhoneNumber?.trim(),
    );
    if (!phone) return undefined;
    // It keeps the codes apart from the number, which is no use without them.
    const country = phone.PhoneCountryCode?.replace(/\D/g, "");
    const area = phone.PhoneAreaCode?.trim();
    return [country && `+${country}`, country ? area?.replace(/^0/, "") : area, phone.PhoneNumber?.trim()]
      .filter(Boolean)
      .join(" ");
  }

  private formatAddress(contact: XeroContact): string | undefined {
    for (const address of contact.Addresses ?? []) {
      if (address.AddressType !== "POBOX" && address.AddressType !== "STREET") continue;
      const parts = [
        address.AddressLine1,
        address.AddressLine2,
        address.City,
        address.Region,
        address.PostalCode,
      ].filter((part) => part?.trim());
      if (parts.length > 0) return parts.join(", ");
    }
    return undefined;
  }

  private mapInvoiceStatus(status: string): string {
    const statusMap: Record<string, string> = {
      DRAFT: "DRAFT",
      SUBMITTED: "PENDING",
      AUTHORISED: "ACTIVE",
      PAID: "COMPLETED",
      VOIDED: "CANCELLED",
    };
    return statusMap[status] || status;
  }
}

export async function createXeroClient(
  integrationId: string,
): Promise<XeroClient> {
  const integration = await prisma.integration.findUnique({
    where: { id: integrationId },
    select: { provider: true, name: true, icon: true, config: true, tenantId: true, realmId: true, companyId: true, tokenExpiresAt: true },
  });

  if (!integration || !isOAuthIntegration(integration, "XERO")) {
    throw new Error("Invalid Xero integration");
  }

  return new XeroClient(integrationId, integration.tenantId || undefined);
}
