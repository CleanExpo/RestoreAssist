/**
 * QuickBooks Integration Client
 * OAuth 2.0 for Intuit QuickBooks Online
 */

import {
  BaseIntegrationClient,
  ListMovedError,
  type CallbackDetails,
  atLeast,
  readWhole,
  type ExternalClientData,
  type ExternalJobData,
  type TokenResponse,
  getClientId,
  getClientSecret,
} from "../base-client";
import { assertOAuthIntegration } from "../oauth-handler";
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
  Mobile?: {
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
    _codeVerifier?: string,
    said?: CallbackDetails,
  ): Promise<TokenResponse> {
    const before = await this.beforeConnecting(said);
    // Without it there is no telling whose records would come in.
    const realmId = said?.realmId?.trim();
    if (!realmId) throw new Error("QuickBooks company was not named in the sign-in");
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
    await this.keepConnection(before, tokenResponse, { realmId });
    this.realmId = realmId;

    return tokenResponse;
  }

  /**
   * Refresh access token
   */
  async refreshAccessToken(): Promise<void> {
    await this.renew((refreshToken) => {
      const clientId = getClientId("QUICKBOOKS");
      const clientSecret = getClientSecret("QUICKBOOKS");
      return fetch(this.config.tokenUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
          Accept: "application/json",
        },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: refreshToken,
        }),
      });
    });
  }

  /**
   * Make QuickBooks API request
   */
  protected async makeRequest<T>(
    endpoint: string,
    options: RequestInit = {},
  ): Promise<T> {
    let tokens = await this.tokens();
    // Whose they are is read with them, so the two are of one connection.
    this.realmId = tokens.realmId ?? this.realmId;
    if (!this.realmId) {
      throw new Error("No QuickBooks realm connected");
    }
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
      tokens = await this.tokens();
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
      await this.noteError(`API Error ${response.status}: ${errorText}`);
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
        [customer.GivenName, customer.FamilyName].filter(Boolean).join(" "),
      email: customer.PrimaryEmailAddr?.Address || undefined,
      phone:
        customer.PrimaryPhone?.FreeFormNumber || customer.Mobile?.FreeFormNumber || undefined,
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
    return readWhole(() => this.readList<T>(entity, where));
  }

  private async readList<T extends { Id: string }>(
    entity: "Customer" | "Invoice",
    where: string,
  ): Promise<T[]> {
    const most = 1000;
    const rows = new Map<string, T>();
    let last: string | undefined;
    let total: number | undefined;
    for (let start = 1; ; start += most - 1) {
      const { QueryResponse } = await this.makeRequest<QuickBooksQueryResponse<T>>(
        `/query?query=SELECT * FROM ${entity}${where} ORDERBY Id STARTPOSITION ${start} MAXRESULTS ${most}`,
      );
      // Left out altogether when there are none, and then nothing else is there.
      const none =
        typeof QueryResponse === "object" &&
        QueryResponse !== null &&
        !Array.isArray(QueryResponse) &&
        Object.keys(QueryResponse).every((key) =>
          ["startPosition", "maxResults", "totalCount"].includes(key),
        );
      const page = none ? [] : QueryResponse?.[entity];
      if (!Array.isArray(page) || !page.every((row) => typeof row?.Id === "string")) {
        throw new Error(`QuickBooks ${entity} answer was not a list`);
      }
      const { startPosition, maxResults } = QueryResponse;
      // Said on any page, it is for the whole list.
      total = atLeast(`QuickBooks ${entity}`, total, QueryResponse.totalCount);
      if (
        (startPosition != null && page.length > 0 && startPosition !== start) ||
        (maxResults != null && page.length < maxResults) ||
        (page.length === 0 && (total ?? 0) > rows.size)
      ) {
        throw new Error(`QuickBooks ${entity} answer was not the whole page from ${start}`);
      }
      if (last !== undefined && page[0]?.Id !== last) {
        throw new ListMovedError(
          `QuickBooks ${entity} list kept changing while it was read. Sync again shortly`,
        );
      }
      const before = rows.size;
      for (const row of page) rows.set(row.Id, row);
      if (page.length < most) {
        if (total !== undefined && rows.size < total) {
          throw new Error(`QuickBooks ${entity} list gave ${rows.size} of ${total} records`);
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
