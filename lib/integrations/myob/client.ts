/**
 * MYOB Integration Client
 * OAuth 2.0 for MYOB AccountRight Live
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

interface MYOBContact {
  UID: string;
  CompanyName?: string;
  FirstName?: string;
  LastName?: string;
  IsIndividual: boolean;
  DisplayID: string;
  Addresses?: Array<{
    Location: number;
    Street?: string;
    City?: string;
    State?: string;
    PostCode?: string;
    Country?: string;
    Phone1?: string;
    Email?: string;
  }>;
  CurrentBalance?: number;
}

interface MYOBJob {
  UID: string;
  Number: string;
  Name: string;
  Description?: string;
  IsActive: boolean;
  Contact?: {
    UID: string;
    Name: string;
  };
  StartDate?: string;
  FinishDate?: string;
  Manager?: string;
  PercentComplete?: number;
}

interface MYOBCompanyFile {
  Id: string;
  Name: string;
  LibraryPath: string;
  ProductVersion: string;
  Country: string;
  Uri: string;
}

interface MYOBPagedResponse<T> {
  Items: T[];
  Count: number;
  NextPageLink?: string;
}

/**
 * RA-6984 — full CustomerPayment resource, as returned by
 * GET .../Sale/CustomerPayment/{uid}. The Sale.CustomerPayment "Created"
 * notification never carries Amount/InvoiceUID; only this fetched-by-UID
 * resource does.
 */
export interface MYOBCustomerPaymentResponse {
  UID: string;
  Date: string;
  AmountReceived: number;
  Invoices?: Array<{
    UID: string;
    Number?: string;
    AmountApplied: number;
  }>;
}

export class MYOBClient extends BaseIntegrationClient {
  private companyFileUri: string | null = null;

  constructor(integrationId: string, companyFileUri?: string) {
    super(integrationId, "MYOB");
    this.companyFileUri = companyFileUri || null;
  }

  /**
   * Get MYOB OAuth authorization URL
   */
  getAuthUrl(redirectUri: string, state: string): string {
    const clientId = getClientId("MYOB");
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
    const clientId = getClientId("MYOB");
    const clientSecret = getClientSecret("MYOB");

    const response = await fetch(this.config.tokenUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: clientId,
        client_secret: clientSecret,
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

    // Fetch company files and store the first one
    await this.fetchAndStoreCompanyFile();

    return tokenResponse;
  }

  /**
   * Fetch and store MYOB company file
   */
  private async fetchAndStoreCompanyFile(): Promise<void> {
    const tokens = await getTokens(this.integrationId, this.provider);
    if (!tokens.accessToken) return;

    const clientId = getClientId("MYOB");
    const response = await fetch(`${this.config.apiBaseUrl}/`, {
      headers: {
        Authorization: `Bearer ${tokens.accessToken}`,
        "x-myobapi-key": clientId,
        "x-myobapi-version": "v2",
      },
    });

    if (response.ok) {
      const companyFiles: MYOBCompanyFile[] = await response.json();
      if (companyFiles.length > 0) {
        this.companyFileUri = companyFiles[0].Uri;
        await prisma.integration.update({
          where: { id: this.integrationId },
          data: { tenantId: companyFiles[0].Id },
        });
      }
    }
  }

  /**
   * Refresh access token
   */
  async refreshAccessToken(): Promise<void> {
    const tokens = await getTokens(this.integrationId, this.provider);

    if (!tokens.refreshToken) {
      throw new Error("No refresh token available");
    }

    const clientId = getClientId("MYOB");
    const clientSecret = getClientSecret("MYOB");

    const response = await fetch(this.config.tokenUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: tokens.refreshToken,
      }),
    });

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
   * Make MYOB API request
   */
  protected async makeRequest<T>(
    endpoint: string,
    options: RequestInit = {},
  ): Promise<T> {
    if (!this.companyFileUri) {
      // Try to get from company files list
      const integration = await prisma.integration.findUnique({
        where: { id: this.integrationId },
        select: { tenantId: true },
      });

      if (integration?.tenantId) {
        // Reconstruct URI from tenant ID
        this.companyFileUri = `${this.config.apiBaseUrl}/${integration.tenantId}`;
      }
    }

    if (!this.companyFileUri) {
      throw new Error("No MYOB company file connected");
    }

    let tokens = await getTokens(this.integrationId, this.provider);
    if (!tokens.accessToken) {
      throw new Error("No access token available");
    }

    if (tokens.isExpired && tokens.refreshToken) {
      await this.refreshAccessToken();
      // Re-fetch tokens after refresh so the request uses the NEW access token
      tokens = await getTokens(this.integrationId, this.provider);
      if (!tokens.accessToken) {
        throw new Error("Token refresh failed — no access token after refresh");
      }
    }

    const clientId = getClientId("MYOB");
    const url = `${this.companyFileUri}${endpoint}`;
    const headers = new Headers(options.headers);
    headers.set("Authorization", `Bearer ${tokens.accessToken}`);
    headers.set("x-myobapi-key", clientId);
    headers.set("x-myobapi-version", "v2");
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
   * Fetch customers from MYOB
   */
  async fetchClients(): Promise<ExternalClientData[]> {
    await assertOAuthIntegration(this.integrationId, this.provider);
    const contacts = await this.listAll<MYOBContact>("/Contact/Customer");
    return contacts.map((contact) => ({
      externalId: contact.UID,
      name:
        contact.CompanyName ||
        `${contact.FirstName || ""} ${contact.LastName || ""}`.trim() ||
        contact.DisplayID,
      email: contact.Addresses?.[0]?.Email || undefined,
      phone: contact.Addresses?.[0]?.Phone1 || undefined,
      address: this.formatAddress(contact),
      rawData: contact as unknown as Record<string, unknown>,
    }));
  }

  /**
   * Every page of a list. Only the query of MYOB's link to the next page is
   * used, so the sign-in is never sent anywhere but the company file.
   */
  private async listAll<T extends { UID: string }>(path: string, first = ""): Promise<T[]> {
    const rows = new Map<string, T>();
    const seen = new Set<string>();
    let next = first;
    let expected: number | undefined;
    for (;;) {
      seen.add(next);
      const page = await this.makeRequest<MYOBPagedResponse<T>>(`${path}${next}`);
      if (!Array.isArray(page?.Items)) throw new Error(`MYOB ${path} answer was not a list`);
      const before = rows.size;
      for (const row of page.Items) rows.set(row.UID, row);
      // Said on any page, it is for the whole list.
      if (typeof page.Count === "number") expected = page.Count;
      const whole = expected !== undefined && rows.size >= expected;
      // Part of a list must not pass for all of it.
      if (rows.size === before && !whole && (page.NextPageLink || seen.size > 1)) {
        throw new Error(`MYOB ${path} list stopped before its end`);
      }
      if (!page.NextPageLink) {
        if (expected !== undefined && !whole) {
          throw new Error(`MYOB ${path} list gave ${rows.size} of ${expected} records`);
        }
        return [...rows.values()];
      }
      const query = new URL(page.NextPageLink, this.config.apiBaseUrl).search;
      if (!query || seen.has(query)) {
        throw new Error(`MYOB ${path} list gave no way to its next page`);
      }
      next = query;
    }
  }

  /**
   * Fetch jobs from MYOB
   */
  async fetchJobs(): Promise<ExternalJobData[]> {
    await assertOAuthIntegration(this.integrationId, this.provider);
    const jobs = await this.listAll<MYOBJob>(
      "/GeneralLedger/Job",
      "?$filter=IsActive eq true",
    );
    return jobs.map((job) => ({
      externalId: job.UID,
      title: job.Name || job.Number,
      status: this.mapJobStatus(job),
      clientExternalId: job.Contact?.UID,
      description: job.Description,
      rawData: job as unknown as Record<string, unknown>,
    }));
  }

  /**
   * Fetch a CustomerPayment resource by its MYOB UID (RA-6984).
   *
   * The Sale.CustomerPayment "Created" notification only ever carries the
   * raw stub { CompanyFileId, EventType, ResourceType, ResourceUID } — never
   * Amount/InvoiceUID (RA-6974 item 1 / #1699). This fetches the full
   * CustomerPayment resource by the notification's ResourceUID so the caller
   * can resolve the real settled amount and the invoice(s) it was applied to.
   */
  async getCustomerPayment(
    uid: string,
  ): Promise<MYOBCustomerPaymentResponse> {
    return this.makeRequest<MYOBCustomerPaymentResponse>(
      `/Sale/CustomerPayment/${uid}`,
    );
  }

  private formatAddress(contact: MYOBContact): string | undefined {
    const address = contact.Addresses?.[0];
    if (!address) return undefined;

    const parts = [
      address.Street,
      address.City,
      address.State,
      address.PostCode,
    ].filter(Boolean);

    return parts.length > 0 ? parts.join(", ") : undefined;
  }

  private mapJobStatus(job: MYOBJob): string {
    if (!job.IsActive) return "INACTIVE";
    if (job.PercentComplete === 100) return "COMPLETED";
    if (job.PercentComplete && job.PercentComplete > 0) return "IN_PROGRESS";
    return "ACTIVE";
  }
}

export async function createMYOBClient(
  integrationId: string,
): Promise<MYOBClient> {
  const integration = await prisma.integration.findUnique({
    where: { id: integrationId },
    select: { provider: true, name: true, icon: true, config: true, tenantId: true, realmId: true, companyId: true, tokenExpiresAt: true },
  });

  if (!integration || !isOAuthIntegration(integration, "MYOB")) {
    throw new Error("Invalid MYOB integration");
  }

  return new MYOBClient(integrationId);
}
