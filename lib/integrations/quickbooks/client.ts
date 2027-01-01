/**
 * QuickBooks Integration Client
 * OAuth 2.0 for Intuit QuickBooks Online
 */

import {
  BaseIntegrationClient,
  type ExternalClientData,
  type ExternalJobData,
  type TokenResponse,
  getClientId,
  getClientSecret,
} from "../base-client";
import {
  getTokens,
  assertOAuthIntegration,
  storeTokens,
  markIntegrationError,
  disconnectIntegration,
} from "../oauth-handler";
import { prisma } from "@/lib/prisma";
import { isOAuthIntegration } from "../identity";

interface QuickBooksCustomer {
  Id: string;
  DisplayName: string;
  CompanyName?: string;
  GivenName?: string;
  FamilyName?: string;
  PrimaryEmailAddr?: {
    Address: string;
  };
  PrimaryPhone?: {
    FreeFormNumber: string;
  };
  BillAddr?: {
    Line1?: string;
    Line2?: string;
    City?: string;
    CountrySubDivisionCode?: string;
    PostalCode?: string;
  };
  Active: boolean;
}

interface QuickBooksInvoice {
  Id: string;
  DocNumber: string;
  TxnDate: string;
  DueDate?: string;
  TotalAmt: number;
  Balance: number;
  CustomerRef?: {
    value: string;
    name: string;
  };
  Line?: Array<{
    Description?: string;
  }>;
  PrivateNote?: string;
}

interface QuickBooksQueryResponse<T> {
  QueryResponse: {
    Customer?: T[];
    Invoice?: T[];
    startPosition?: number;
    maxResults?: number;
    totalCount?: number;
  };
}

/**
 * RA-6984 — full Payment entity, as returned by GET .../payment/{id}.
 * The webhook CDC notification never carries Line/LinkedTxn/TotalAmt; only
 * this fetched-by-id entity does.
 */
export interface QuickBooksPaymentResponse {
  Id: string;
  TotalAmt: number;
  TxnDate: string;
  PaymentRefNum?: string;
  Line?: Array<{
    Amount: number;
    LinkedTxn?: Array<{ TxnId: string; TxnType: string }>;
  }>;
}

export class QuickBooksClient extends BaseIntegrationClient {
  private realmId: string | null = null;

  constructor(integrationId: string, realmId?: string) {
    super(integrationId, "QUICKBOOKS");
    this.realmId = realmId || null;
  }

  /**
   * Get QuickBooks OAuth authorization URL
   */
  getAuthUrl(redirectUri: string, state: string): string {
    const clientId = getClientId("QUICKBOOKS");
    const params = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      state,
      scope: this.config.scopes.join(" "),
    });

    return `${this.config.authUrl}?${params.toString()}`;
  }

  /**
   * Exchange authorization code for tokens
   */
  async exchangeCodeForTokens(
    code: string,
    redirectUri: string,
  ): Promise<TokenResponse> {
    await assertOAuthIntegration(this.integrationId, this.provider);
    const clientId = getClientId("QUICKBOOKS");
    const clientSecret = getClientSecret("QUICKBOOKS");

    const response = await fetch(this.config.tokenUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
        Accept: "application/json",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
      }),
    });

    if (!response.ok) {
      const error = await response.text();
      throw new Error(`Token exchange failed: ${error}`);
    }

    const tokenResponse: TokenResponse = await response.json();
    await this.handleTokenResponse(tokenResponse);

    return tokenResponse;
  }

  /**
   * Store realm ID from callback
   */
  async setRealmId(realmId: string): Promise<void> {
    await assertOAuthIntegration(this.integrationId, this.provider);
    this.realmId = realmId;
    await prisma.integration.update({
      where: { id: this.integrationId },
      data: { realmId },
    });
  }

  /**
   * Refresh access token
   */
  async refreshAccessToken(): Promise<void> {
    const tokens = await getTokens(this.integrationId, this.provider);

    if (!tokens.refreshToken) {
      throw new Error("No refresh token available");
    }

    const clientId = getClientId("QUICKBOOKS");
    const clientSecret = getClientSecret("QUICKBOOKS");

    const response = await fetch(this.config.tokenUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
        Accept: "application/json",
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: tokens.refreshToken,
      }),
    });

    if (!response.ok) {
      const error = await response.text();
      // RA-1308 — 400 invalid_grant / 401 means the refresh token is
      // permanently dead (user revoked app, reauth needed). DISCONNECT
      // so the UI can prompt reconnect. Other failures (5xx, network)
      // stay in ERROR so retry can recover.
      const isTerminal =
        response.status === 401 ||
        response.status === 403 ||
        (response.status === 400 && /invalid_grant/i.test(error));
      if (isTerminal) {
        await disconnectIntegration(this.integrationId, this.provider);
      } else {
        await markIntegrationError(
          this.integrationId,
          `Token refresh failed: ${error}`,
          this.provider,
        );
      }
      throw new Error(`Token refresh failed: ${error}`);
    }

    const tokenResponse: TokenResponse = await response.json();
    await storeTokens(
      this.integrationId,
      tokenResponse.access_token,
      tokenResponse.refresh_token || tokens.refreshToken,
      tokenResponse.expires_in,
      this.provider,
      { renews: tokens },
    );
  }

  /**
   * Make QuickBooks API request
   */
  protected async makeRequest<T>(
    endpoint: string,
    options: RequestInit = {},
  ): Promise<T> {
    if (!this.realmId) {
      const integration = await prisma.integration.findUnique({
        where: { id: this.integrationId },
        select: { realmId: true },
      });
      this.realmId = integration?.realmId || null;
    }

    if (!this.realmId) {
      throw new Error("No QuickBooks realm connected");
    }

    let tokens = await getTokens(this.integrationId, this.provider);
    if (!tokens.accessToken) {
      throw new Error("No access token available");
    }

    // RA-1220 — proactive refresh (5-min window) to mirror Xero token-manager.
    const FIVE_MINUTES_MS = 5 * 60 * 1000;
    const needsRefresh =
      tokens.isExpired ||
      (tokens.tokenExpiresAt != null &&
        tokens.tokenExpiresAt.getTime() - Date.now() < FIVE_MINUTES_MS);
    if (needsRefresh && tokens.refreshToken) {
      await this.refreshAccessToken();
      // Re-fetch tokens after refresh so the request uses the NEW access token
      tokens = await getTokens(this.integrationId, this.provider);
      if (!tokens.accessToken) {
        throw new Error("Token refresh failed — no access token after refresh");
      }
    }

    const url = `${this.config.apiBaseUrl}/${this.realmId}${endpoint}`;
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
   * Fetch customers from QuickBooks
   */
  async fetchClients(): Promise<ExternalClientData[]> {
    await assertOAuthIntegration(this.integrationId, this.provider);
    const customers = await this.listAll<QuickBooksCustomer>(
      "Customer",
      " WHERE Active = true",
    );
    return customers.map((customer) => ({
      externalId: customer.Id,
      name:
        customer.DisplayName ||
        customer.CompanyName ||
        `${customer.GivenName} ${customer.FamilyName}`.trim(),
      email: customer.PrimaryEmailAddr?.Address || undefined,
      phone: customer.PrimaryPhone?.FreeFormNumber || undefined,
      address: this.formatAddress(customer),
      rawData: customer as unknown as Record<string, unknown>,
    }));
  }

  /**
   * Every record of a kind, in the order of their ids. QuickBooks gives at most
   * 1,000 at a time and counts places, so one taken off the list while we read
   * moves the rest up and hides one. Each page therefore begins with the last
   * record of the page before. When it does not, the list is read again.
   */
  private async listAll<T extends { Id: string }>(
    entity: "Customer" | "Invoice",
    where = "",
  ): Promise<T[]> {
    for (let tries = 0; tries < 3; tries++) {
      const rows = await this.readList<T>(entity, where);
      if (rows) return rows;
    }
    throw new Error(`QuickBooks ${entity} list kept changing while it was read. Sync again shortly`);
  }

  /** null when the list moved while it was read. */
  private async readList<T extends { Id: string }>(
    entity: "Customer" | "Invoice",
    where: string,
  ): Promise<T[] | null> {
    const most = 1000;
    const rows = new Map<string, T>();
    let last: string | undefined;
    for (let start = 1; ; start += most - 1) {
      const { QueryResponse } = await this.makeRequest<QuickBooksQueryResponse<T>>(
        `/query?query=SELECT * FROM ${entity}${where} ORDERBY Id STARTPOSITION ${start} MAXRESULTS ${most}`,
      );
      if (!QueryResponse) throw new Error(`QuickBooks ${entity} answer was not a list`);
      // Left out altogether when there are none.
      const page = QueryResponse[entity] ?? [];
      const { startPosition, maxResults, totalCount } = QueryResponse;
      if (
        !Array.isArray(page) ||
        (startPosition != null && page.length > 0 && startPosition !== start) ||
        (maxResults != null && page.length < maxResults) ||
        (page.length === 0 && (totalCount ?? 0) > rows.size)
      ) {
        throw new Error(`QuickBooks ${entity} answer was not the whole page from ${start}`);
      }
      if (last !== undefined && page[0]?.Id !== last) return null;
      const before = rows.size;
      for (const row of page) rows.set(row.Id, row);
      if (page.length < most) {
        if (totalCount != null && rows.size < totalCount) {
          throw new Error(`QuickBooks ${entity} list gave ${rows.size} of ${totalCount} records`);
        }
        return [...rows.values()];
      }
      if (rows.size === before) {
        throw new Error(`QuickBooks ${entity} list did not move past ${start}`);
      }
      last = page[page.length - 1].Id;
    }
  }

  /**
   * Fetch invoices as jobs from QuickBooks
   */
  async fetchJobs(): Promise<ExternalJobData[]> {
    await assertOAuthIntegration(this.integrationId, this.provider);
    const invoices = await this.listAll<QuickBooksInvoice>("Invoice");
    return invoices.map((invoice) => ({
      externalId: invoice.Id,
      title: invoice.DocNumber || `Invoice ${invoice.Id}`,
      status: this.mapInvoiceStatus(invoice),
      clientExternalId: invoice.CustomerRef?.value,
      description: invoice.PrivateNote || invoice.Line?.[0]?.Description,
      rawData: invoice as unknown as Record<string, unknown>,
    }));
  }

  /**
   * Fetch a Payment entity by its QuickBooks ID (RA-6984).
   *
   * The Payment CDC webhook notification only ever carries
   * { name, id, operation, lastUpdated } — never LinkedTxn/TotalAmt (RA-6974
   * item 1 / #1699). This fetches the full Payment entity by the CDC
   * entity's id so the caller can resolve the real settled amount and the
   * invoice it was applied to.
   */
  async getPayment(paymentId: string): Promise<QuickBooksPaymentResponse> {
    const response = await this.makeRequest<{
      Payment: QuickBooksPaymentResponse;
    }>(`/payment/${paymentId}`);
    return response.Payment;
  }

  private formatAddress(customer: QuickBooksCustomer): string | undefined {
    if (!customer.BillAddr) return undefined;

    const parts = [
      customer.BillAddr.Line1,
      customer.BillAddr.Line2,
      customer.BillAddr.City,
      customer.BillAddr.CountrySubDivisionCode,
      customer.BillAddr.PostalCode,
    ].filter(Boolean);

    return parts.length > 0 ? parts.join(", ") : undefined;
  }

  private mapInvoiceStatus(invoice: QuickBooksInvoice): string {
    if (invoice.Balance === 0) return "PAID";
    if (invoice.Balance < invoice.TotalAmt) return "PARTIAL";
    return "PENDING";
  }
}

export async function createQuickBooksClient(
  integrationId: string,
): Promise<QuickBooksClient> {
  const integration = await prisma.integration.findUnique({
    where: { id: integrationId },
    select: { provider: true, name: true, icon: true, config: true, tenantId: true, realmId: true, companyId: true, tokenExpiresAt: true },
  });

  if (!integration || !isOAuthIntegration(integration, "QUICKBOOKS")) {
    throw new Error("Invalid QuickBooks integration");
  }

  return new QuickBooksClient(integrationId, integration.realmId || undefined);
}
