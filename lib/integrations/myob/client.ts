/**
 * MYOB Integration Client
 * OAuth 2.0 for MYOB AccountRight Live
 */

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
import { assertOAuthIntegration } from "../oauth-handler";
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
    _codeVerifier?: string,
    said?: CallbackDetails,
  ): Promise<TokenResponse> {
    const before = await this.beforeConnecting(said);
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
    const file = await this.companyFileOf(
      tokenResponse.access_token,
      said?.businessId?.trim() || null,
      before.tenantId,
    );
    await this.keepConnection(before, tokenResponse, { tenantId: file.Id });
    this.companyFileUri = file.Uri;

    return tokenResponse;
  }

  /**
   * The company file these tokens are for: the one MYOB says was picked, else
   * the one connected before, else the only one there is. Several with nothing
   * to tell them apart, or none, and there is no telling whose records would
   * come in, so nothing is connected.
   */
  private async companyFileOf(
    accessToken: string,
    picked: string | null,
    connectedBefore: string | null,
  ): Promise<MYOBCompanyFile> {
    const response = await fetch(`${this.config.apiBaseUrl}/`, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "x-myobapi-key": getClientId("MYOB"),
        "x-myobapi-version": "v2",
      },
    });
    if (!response.ok) {
      throw new Error(`MYOB company file list was not available (${response.status})`);
    }
    const listed: unknown = await response.json();
    const files = (Array.isArray(listed) ? (listed as MYOBCompanyFile[]) : []).filter(
      (file) => typeof file?.Id === "string" && file.Id.trim() && file.Uri,
    );
    const named = (id: string | null) =>
      id === null ? undefined : files.find(({ Id }) => Id.toLowerCase() === id.toLowerCase());
    if (files.length === 0) throw new Error("MYOB company file list had none for this sign-in");
    const file = picked
      ? named(picked)
      : (named(connectedBefore) ?? (files.length === 1 ? files[0] : undefined));
    if (!file) {
      throw new Error(
        picked
          ? "MYOB company file list did not have the one that was picked"
          : "Multiple MYOB company files are open to this sign-in and none was picked",
      );
    }
    return file;
  }

  /**
   * Refresh access token
   */
  async refreshAccessToken(): Promise<void> {
    await this.renew((refreshToken) => {
      const clientId = getClientId("MYOB");
      const clientSecret = getClientSecret("MYOB");
      return fetch(this.config.tokenUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id: clientId,
          client_secret: clientSecret,
          refresh_token: refreshToken,
        }),
      });
    });
  }

  /**
   * Make MYOB API request
   */
  protected async makeRequest<T>(
    endpoint: string,
    options: RequestInit = {},
  ): Promise<T> {
    let tokens = await this.tokens();
    // Whose they are is read with them, so the two are of one connection.
    if (!this.companyFileUri && tokens.tenantId) {
      this.companyFileUri = `${this.config.apiBaseUrl}/${tokens.tenantId}`;
    }
    if (!this.companyFileUri) {
      throw new Error("No MYOB company file connected");
    }
    if (!tokens.accessToken) {
      throw new Error("No access token available");
    }

    if (tokens.isExpired && tokens.refreshToken) {
      await this.refreshAccessToken();
      // Re-fetch tokens after refresh so the request uses the NEW access token
      tokens = await this.tokens();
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
      await this.noteError(`API Error ${response.status}: ${errorText}`);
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
      // The first that is filled in: a customer can have five addresses.
      email: contact.Addresses?.find(({ Email }) => Email)?.Email || undefined,
      phone: contact.Addresses?.find(({ Phone1 }) => Phone1)?.Phone1 || undefined,
      address: this.formatAddress(contact),
      rawData: contact as unknown as Record<string, unknown>,
    }));
  }

  /**
   * Every page of a list. Only the query of MYOB's link to the next page is
   * used, so the sign-in is never sent anywhere but the company file.
   */
  private listAll<T extends { UID: string }>(path: string, first = ""): Promise<T[]> {
    return readWhole(() => this.readList<T>(path, first));
  }

  private async readList<T extends { UID: string }>(path: string, first: string): Promise<T[]> {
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
      expected = atLeast(`MYOB ${path}`, expected, page.Count);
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
    for (const { Street, City, State, PostCode } of contact.Addresses ?? []) {
      const parts = [Street, City, State, PostCode].filter(Boolean);
      if (parts.length > 0) return parts.join(", ");
    }
    return undefined;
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
