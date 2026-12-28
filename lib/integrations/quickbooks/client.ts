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
    startPosition: number;
    maxResults: number;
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
    try {
      const response = await this.makeRequest<
        QuickBooksQueryResponse<QuickBooksCustomer>
      >(
        "/query?query=SELECT * FROM Customer WHERE Active = true MAXRESULTS 1000",
      );

      const customers = response.QueryResponse.Customer || [];
      const mappedClients: ExternalClientData[] = customers.map((customer) => ({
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

      await this.logSyncResult("CLIENTS", mappedClients.length);
      return mappedClients;
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      await this.logSyncResult("CLIENTS", 0, 0, errorMessage);
      throw error;
    }
  }

  /**
   * Fetch invoices as jobs from QuickBooks
   */
  async fetchJobs(): Promise<ExternalJobData[]> {
    await assertOAuthIntegration(this.integrationId, this.provider);
    try {
      const response = await this.makeRequest<
        QuickBooksQueryResponse<QuickBooksInvoice>
      >(
        "/query?query=SELECT * FROM Invoice ORDERBY TxnDate DESC MAXRESULTS 1000",
      );

      const invoices = response.QueryResponse.Invoice || [];
      const mappedJobs: ExternalJobData[] = invoices.map((invoice) => ({
        externalId: invoice.Id,
        title: invoice.DocNumber || `Invoice ${invoice.Id}`,
        status: this.mapInvoiceStatus(invoice),
        clientExternalId: invoice.CustomerRef?.value,
        description: invoice.PrivateNote || invoice.Line?.[0]?.Description,
        rawData: invoice as unknown as Record<string, unknown>,
      }));

      await this.logSyncResult("JOBS", mappedJobs.length);
      return mappedJobs;
    } catch (error) {
      const errorMessage =
        error instanceof Error ? error.message : String(error);
      await this.logSyncResult("JOBS", 0, 0, errorMessage);
      throw error;
    }
  }

  /**
   * Sync clients to database
   */
  async syncClients(): Promise<number> {
    const clients = await this.fetchClients();
    let synced = 0;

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
          rawData: client.rawData as any,
        },
        update: {
          name: client.name,
          email: client.email,
          phone: client.phone,
          address: client.address,
          rawData: client.rawData as any,
          lastSyncedAt: new Date(),
        },
      });
      synced++;
    }

    return synced;
  }

  /**
   * Sync jobs to database
   */
  async syncJobs(): Promise<number> {
    const jobs = await this.fetchJobs();
    let synced = 0;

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
          description: job.description,
          rawData: job.rawData as any,
        },
        update: {
          title: job.title,
          status: job.status,
          clientExternalId: job.clientExternalId ?? null,
          description: job.description,
          rawData: job.rawData as any,
          lastSyncedAt: new Date(),
        },
      });
      synced++;
    }

    return synced;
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
