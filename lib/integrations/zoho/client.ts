/**
 * Zoho CRM client.
 *
 * OAuth is region-aware (accounts.zoho.*). CRM calls go to the api_domain
 * Zoho returned at token exchange, and only when that host is on the
 * published allowlist. Record parsing follows the v6 `{ data, info }`
 * envelope. That shape is the published contract, not a live-tenant capture,
 * so a body that is not a record list is logged by key name and counted as
 * a failed module rather than a silent zero.
 */

import {
  saveEach,
  saveIn,
  saveSyncedClient,
  saveSyncedJob,
  type SyncOwner,
} from "@/lib/integrations/save-synced";
import { sentOutDeals } from "./sent-out";
import {
  BaseIntegrationClient,
  type CallbackDetails,
  type ExternalClientData,
  type ExternalJobData,
  type TokenResponse,
  getClientId,
  getClientSecret,
} from "../base-client";
import { assertOAuthIntegration } from "../oauth-handler";
import { readMarks } from "@/lib/integrations/synced-marks";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { ownRecords } from "@/lib/auth/own-records";
import {
  fillBlankClientDetails,
  findClientByEmail,
  holdReportsOfSyncedClient,
  lockClient,
  lockSyncedClient,
  mailboxOf,
  otherPersonWithMailbox,
  sameName,
} from "@/lib/clients/keep-client-details";
import { linkLateClient } from "@/lib/clients/link-late-client";
import { isOAuthIntegration } from "../identity";
import { DEFAULT_RETRY_OPTIONS, retryWithExponentialBackoff } from "../retry";
import { withRateLimit } from "../rate-limiter";
import {
  accountsServerForRegion,
  allowApiDomain,
  apiDomainForRegion,
  resolveZohoRegion,
  type ZohoConnectRegion,
  type ZohoRegion,
} from "./regions";
import { redactSecrets } from "./redact";
import {
  ZOHO_MODULE_FIELDS,
  mapZohoAccount,
  mapZohoContact,
  mapZohoDeal,
  mapZohoLead,
  readZohoPage,
  zohoHistoricalExternalId,
  zohoRecordId,
  type ZohoModule,
  zohoCompanyOf,
} from "./map";

const PER_PAGE = 200;
/** Zoho lists at most 100,000 records, and only the first 2,000 without a page token. */
const MAX_PAGES = 100_000 / PER_PAGE;
const PAGES_WITHOUT_TOKEN = 2_000 / PER_PAGE;

function httpFailure(message: string, status: number): Error {
  const error = new Error(message) as Error & { status: number };
  error.status = status;
  return error;
}

interface ZohoBinding {
  region: ZohoRegion;
  apiDomain: string;
  userId: string;
  workspaceId: string | null;
}

/** Who the lead is. Its title can be a job, so it is not a name. */
function leadName(raw: Record<string, unknown> | undefined): string | undefined {
  const text = (value: unknown) =>
    typeof value === "string" ? value.trim() : "";
  const person =
    text(raw?.Full_Name) ||
    [text(raw?.First_Name), text(raw?.Last_Name)].filter(Boolean).join(" ");
  return person || text(raw?.Company) || undefined;
}

/** The customer a lead is. null for a deal, which only names one. */
function leadCustomer(job: ExternalJobData): ExternalClientData | null {
  if (!job.externalId.startsWith("lead:")) return null;
  const text = (value: unknown) =>
    typeof value === "string" && value.trim() ? value.trim() : undefined;
  const email = text(job.rawData?.Email);
  return {
    externalId: job.externalId,
    name: leadName(job.rawData) ?? email ?? job.title,
    email,
    phone: text(job.rawData?.Phone) ?? text(job.rawData?.Mobile),
    address: job.address,
    rawData: job.rawData,
  };
}

export class ZohoClient extends BaseIntegrationClient {
  constructor(integrationId: string) {
    super(integrationId, "ZOHO");
  }

  getAuthUrl(redirectUri: string, state: string, region: ZohoConnectRegion = "AU"): string {
    const params = new URLSearchParams({
      response_type: "code",
      client_id: getClientId("ZOHO"),
      redirect_uri: redirectUri,
      scope: this.config.scopes.join(","),
      access_type: "offline",
      prompt: "consent",
      state,
    });
    return `${accountsServerForRegion(region)}/oauth/v2/auth?${params.toString()}`;
  }

  async exchangeCodeForTokens(
    code: string,
    redirectUri: string,
    _codeVerifier?: string,
    said?: CallbackDetails,
  ): Promise<TokenResponse> {
    const before = await this.beforeConnecting(said);
    // Where Zoho says the account is, then what was chosen, then where it was.
    const region = resolveZohoRegion(
      said?.region || before.companyId
        ? { companyId: said?.region || before.companyId }
        : { apiDomain: before.tenantId },
    );
    const response = await fetch(`${accountsServerForRegion(region)}/oauth/v2/token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: getClientId("ZOHO"),
        client_secret: getClientSecret("ZOHO"),
        redirect_uri: redirectUri,
        code,
      }),
      signal: AbortSignal.timeout(15000),
    });
    const parsed = await this.readTokenResponse(response);
    if ("error" in parsed) throw httpFailure("Zoho token exchange failed", parsed.status);
    await this.keepConnection(before, parsed, {
      tenantId: allowApiDomain(parsed.api_domain) ?? apiDomainForRegion(region),
      companyId: region,
    });
    return {
      access_token: parsed.access_token,
      refresh_token: parsed.refresh_token,
      expires_in: parsed.expires_in,
      token_type: parsed.token_type,
    };
  }

  async refreshAccessToken(): Promise<void> {
    const tokens = await this.tokens();
    if (!tokens.refreshToken) {
      throw new Error("No refresh token available");
    }
    const binding = await this.binding();
    const response = await fetch(`${accountsServerForRegion(binding.region)}/oauth/v2/token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: getClientId("ZOHO"),
        client_secret: getClientSecret("ZOHO"),
        refresh_token: tokens.refreshToken,
      }),
      signal: AbortSignal.timeout(15000),
    });
    const parsed = await this.readTokenResponse(response);
    if ("error" in parsed) {
      return this.renewalFailed(
        tokens,
        httpFailure(
          parsed.terminal ? "Zoho token refresh was rejected" : "Zoho token refresh failed",
          parsed.status,
        ),
        parsed.terminal,
      );
    }
    await this.keepRenewed(tokens, parsed, allowApiDomain(parsed.api_domain) ?? undefined);
  }

  async fetchClients(): Promise<ExternalClientData[]> {
    await assertOAuthIntegration(this.integrationId, this.provider);
    const contacts = await this.listModule("Contacts");
    const accounts = await this.listModule("Accounts");
    const mapped = [
      ...contacts.flatMap((row) => {
        const client = mapZohoContact(row);
        return client ? [client] : [];
      }),
      ...accounts.flatMap((row) => {
        const client = mapZohoAccount(row);
        return client ? [client] : [];
      }),
    ];
    return mapped;
  }

  async fetchJobs(): Promise<ExternalJobData[]> {
    await assertOAuthIntegration(this.integrationId, this.provider);
    const deals = await this.listModule("Deals");
    const leads = await this.listModule("Leads");
    return [
      ...deals.flatMap((row) => {
        const job = mapZohoDeal(row);
        return job ? [job] : [];
      }),
      ...leads.flatMap((row) => {
        const job = mapZohoLead(row);
        return job ? [job] : [];
      }),
    ];
  }

  /**
   * Pull contacts and accounts into ExternalClient, and into Client when the
   * row has an email. Re-runs upsert the same external id and the same
   * (user, email) client.
   */
  async syncClients(): Promise<number> {
    await assertOAuthIntegration(this.integrationId, this.provider);
    const binding = await this.binding();
    return this.syncList(
      "clients",
      () => this.fetchClients(),
      (clients, readFrom, owner) =>
        saveEach(clients, (client) =>
          saveIn(this.integrationId, owner, { type: "CLIENTS", readFrom }, (tx) =>
            this.saveCustomer(tx, binding, owner, client, readFrom),
          ),
        ),
      [{ table: "clients", kinds: ["contact:", "account:"] }],
    );
  }

  /** Keeps one synced customer, their client, and the jobs of theirs that are in. */
  private async saveCustomer(
    tx: Prisma.TransactionClient,
    binding: ZohoBinding,
    owner: SyncOwner,
    client: ExternalClientData,
    readFrom: Date,
  ): Promise<boolean> {
    const found: { contactId?: string | null } = {};
    // No email now does not undo a link made before.
    const saved = await saveSyncedClient(
      tx,
      this.integrationId,
      owner,
      client,
      readFrom,
      async () => (found.contactId = await this.mirrorCustomer(tx, binding, owner.own, client)),
    );
    // A later sync has been, and what it read is what they are now.
    const { contactId } = found;
    if (!saved || !contactId) return saved;

    // Their jobs that were imported first get them now.
    const reports = await holdReportsOfSyncedClient(tx, this.integrationId, client.externalId, owner);
    if (reports.length === 0) return saved;
    const kept = await tx.client.findUniqueOrThrow({
      where: { id: contactId },
      select: { id: true, name: true },
    });
    await linkLateClient(
      tx,
      { ...owner.own, workspaceId: binding.workspaceId, id: { in: reports } },
      kept,
      client.name,
    );
    return saved;
  }

  /**
   * The client this Zoho record was made from, when RestoreAssist sent it. An
   * account is the business its client works for, and other people do too, so
   * it is that client only when it has the client's own name.
   */
  private async clientSentOut(
    tx: Prisma.TransactionClient,
    { externalId, name }: ExternalClientData,
  ): Promise<string | null> {
    const [kind, zohoId] = externalId.split(":");
    const sentAs = { contact: "ra-customer:", account: "ra-account:" }[kind];
    if (!sentAs || !zohoId) return null;
    // One account can stand for several clients, and then it is nobody's own.
    const sent = await tx.externalClient.findMany({
      where: {
        integrationId: this.integrationId,
        externalId: { startsWith: sentAs },
        rawData: { path: ["zohoId"], equals: zohoId },
      },
      select: { externalId: true },
      take: 2,
    });
    if (sent.length !== 1) return null;
    const clientId = sent[0].externalId.slice(sentAs.length);
    if (kind === "contact") return clientId;
    const client = await tx.client.findUnique({
      where: { id: clientId },
      select: { name: true },
    });
    return client && sameName(client.name, name) ? clientId : null;
  }

  /** Whether RestoreAssist sent this company for that client, who has another name. */
  private async onlyWorksThere(
    tx: Prisma.TransactionClient,
    { externalId, name }: ExternalClientData,
    clientId: string,
  ): Promise<boolean> {
    if (!externalId.startsWith("account:")) return false;
    const sent = await tx.externalClient.findFirst({
      where: {
        integrationId: this.integrationId,
        externalId: `ra-account:${clientId}`,
        rawData: { path: ["zohoId"], equals: externalId.slice("account:".length) },
      },
      select: { id: true },
    });
    if (!sent) return false;
    const client = await tx.client.findUnique({ where: { id: clientId }, select: { name: true } });
    return client !== null && !sameName(client.name, name);
  }

  /**
   * Pull deals and leads into ExternalJob and HistoricalJob (source `zoho`).
   * The historical id includes the integration id so two organisations cannot
   * collide on Zoho's record id. A lead is also its own customer. All of a
   * record is kept together or none of it is.
   */
  async syncJobs(): Promise<number> {
    await assertOAuthIntegration(this.integrationId, this.provider);
    const binding = await this.binding();
    return this.syncList(
      "jobs",
      () => this.fetchJobs(),
      async (jobs, readFrom, owner) => {
        const listed = new Set(jobs.map(({ externalId }) => externalId));
        const sentOut = await sentOutDeals(prisma, this.integrationId, owner.userId, jobs);
        return saveEach(jobs, (job) =>
          saveIn(this.integrationId, owner, { type: "JOBS", readFrom }, async (tx) => {
            const lead = leadCustomer(job);
            // Before the job: an import takes hold of the two in that order.
            if (lead) await lockSyncedClient(tx, this.integrationId, lead.externalId);
            const saved = await saveSyncedJob(
              tx,
              this.integrationId,
              owner,
              job,
              readFrom,
              // It may have been sent while the list was being read.
              async (before) =>
                sentOut.has(job.externalId) ||
                ((!before || readMarks(before.rawData).ours === true) &&
                  (await sentOutDeals(tx, this.integrationId, owner.userId, [job], listed)).size > 0),
            );
            // As a later sync kept it, and so is its history.
            if (!saved) return false;
            if (lead) await this.saveCustomer(tx, binding, owner, lead, readFrom);
            await this.mirrorHistorical(tx, binding.userId, job);
            return true;
          }),
        );
      },
      // A lead is on this list as a job and as its customer.
      [{ table: "jobs" }, { table: "clients", kinds: ["lead:"] }],
    );
  }

  async upsertRecord(
    module: "Contacts" | "Accounts" | "Deals",
    body: { data: Record<string, unknown>[]; duplicate_check_fields: string[] },
  ): Promise<string> {
    const response = await this.crmRequest(`/${module}/upsert`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const id = zohoRecordId(response);
    if (!id) {
      const page = readZohoPage(response);
      throw new Error(`Zoho ${module} upsert failed${page.errorCode ? `: ${page.errorCode}` : ""}`);
    }
    return id;
  }

  /**
   * The client this record is, made if there is none yet. Details kept on a
   * client in RestoreAssist are never replaced by a sync: only blanks are
   * filled in. null takes off a link that was wrong, undefined leaves it.
   */
  private async mirrorCustomer(
    tx: Prisma.TransactionClient,
    { userId, workspaceId }: ZohoBinding,
    own: Awaited<ReturnType<typeof ownRecords>>,
    client: ExternalClientData,
  ): Promise<string | null | undefined> {
    const company = zohoCompanyOf(client.rawData);
    const all = { phone: client.phone, address: client.address, company };
    // Linked before: still that client, whatever its email is now.
    const synced = await tx.externalClient.findUnique({
      where: {
        integrationId_externalId: {
          integrationId: this.integrationId,
          externalId: client.externalId,
        },
      },
      select: { contactId: true, phone: true, address: true, rawData: true },
    });
    // What Zoho said before was offered before. Empty here now, somebody took
    // it off.
    const unless = (value: string | undefined, said: string | null | undefined) =>
      value?.trim() === said?.trim() ? undefined : value;
    const news = synced && {
      phone: unless(client.phone, synced.phone),
      address: unless(client.address, synced.address),
      company: unless(company, zohoCompanyOf(synced.rawData)),
    };
    // A company that was taken for somebody who only works there is let go.
    if (synced?.contactId && (await this.onlyWorksThere(tx, client, synced.contactId))) {
      return null;
    }
    const known = synced?.contactId ?? (await this.clientSentOut(tx, client));
    const linked = known
      ? await tx.client.findFirst({
          where: { id: known, ...own, workspaceId },
          select: { id: true },
        })
      : null;
    if (linked && (await lockClient(tx, linked.id))) {
      const fresh = synced?.contactId && news ? news : all;
      await fillBlankClientDetails(tx, linked.id, await this.neverOffered(tx, linked.id, fresh));
      return linked.id;
    }
    // Without an email there is no telling who they are here.
    const email = client.email ? mailboxOf(client.email) : "";
    if (!email) return undefined;
    const existing = await findClientByEmail(tx, own, email);
    // An email belongs to one client. One in another workspace is not this one.
    if (existing && existing.workspaceId !== workspaceId) return undefined;
    // One made for a business they have left. It keeps the email, and it is
    // not theirs to link, so this customer waits on the import list.
    if (
      !existing &&
      (await tx.client.findFirst({ where: { userId, email }, select: { id: true } }))
    ) {
      return undefined;
    }
    // Still there, and nobody has corrected its email since.
    const held = existing && (await lockClient(tx, existing.id));
    if (existing && held?.email === existing.email) {
      // Two people can share a mailbox, and the second is not the first. It
      // waits on the import list, where somebody can say they are the same.
      const other = await otherPersonWithMailbox(tx, held, {
        integrationId: this.integrationId,
        externalId: client.externalId,
        name: client.name,
      });
      if (other) return undefined;
      await fillBlankClientDetails(tx, existing.id, await this.neverOffered(tx, existing.id, all));
      return existing.id;
    }
    const created = await tx.client.create({
      data: {
        userId,
        workspaceId,
        email,
        name: client.name,
        phone: client.phone,
        address: client.address,
        company,
      },
      select: { id: true },
    });
    return created.id;
  }

  /**
   * Without what another Zoho record of this client said before. That was
   * offered then, so where it is empty here now somebody took it off.
   */
  private async neverOffered<T extends Partial<Record<"phone" | "address" | "company", string>>>(
    tx: Prisma.TransactionClient,
    clientId: string,
    details: T,
  ): Promise<T> {
    const others = await tx.externalClient.findMany({
      where: { integrationId: this.integrationId, contactId: clientId },
      select: { phone: true, address: true, rawData: true },
      take: 100,
    });
    const said = {
      phone: others.map(({ phone }) => phone?.trim()),
      address: others.map(({ address }) => address?.trim()),
      company: others.map(({ rawData }) => zohoCompanyOf(rawData)?.trim()),
    };
    return Object.fromEntries(
      Object.entries(details).filter(
        ([key, value]) => value && !said[key as keyof typeof said].includes(value.trim()),
      ),
    ) as T;
  }

  private async mirrorHistorical(
    tx: Prisma.TransactionClient,
    userId: string,
    job: ExternalJobData & { customerName?: string },
  ): Promise<void> {
    const module = job.externalId.startsWith("lead:") ? "Leads" : "Deals";
    const zohoId = job.externalId.slice(job.externalId.indexOf(":") + 1);
    const raw = job.rawData ?? {};
    const suburb = typeof raw.City === "string" && raw.City.trim() ? raw.City.trim() : "Unknown";
    const state = typeof raw.State === "string" && raw.State.trim() ? raw.State.trim() : "Unknown";
    const postcode = typeof raw.Zip_Code === "string" && raw.Zip_Code.trim() ? raw.Zip_Code.trim() : "0000";
    const text = (value: unknown) =>
      typeof value === "string" && value.trim() ? value.trim() : null;
    // Written as empty, so one cleared in Zoho does not stay here.
    const customerName = text(raw.Company) ?? text(raw.Full_Name) ?? text(job.customerName);
    const externalId = zohoHistoricalExternalId(this.integrationId, module, zohoId);
    const data = {
      jobNumber: zohoId.slice(0, 64),
      jobName: job.title.slice(0, 200),
      description: job.description || job.title,
      claimType: "GENERAL",
      address: job.address ?? null,
      suburb,
      state,
      postcode,
      customerName,
    };
    await tx.historicalJob.upsert({
      where: { source_externalId: { source: "zoho", externalId } },
      create: { tenantId: userId, source: "zoho", externalId, ...data },
      update: data,
    });
  }

  private async listModule(module: ZohoModule): Promise<Record<string, unknown>[]> {
    // By id: a record that moves between pages while we read is listed twice.
    const rows = new Map<string, Record<string, unknown>>();
    const seenTokens = new Set<string>();
    const fields = encodeURIComponent(ZOHO_MODULE_FIELDS[module]);
    let pageToken: string | undefined;
    for (let page = 1; page <= MAX_PAGES; page++) {
      // Zoho refuses a request that carries both.
      const position = pageToken
        ? `page_token=${encodeURIComponent(pageToken)}`
        : `page=${page}`;
      const body = await this.crmRequest(
        `/${module}?fields=${fields}&per_page=${PER_PAGE}&${position}`,
      );
      if (body === null && page > 1) {
        throw new Error(`Zoho ${module} list promised more than page ${page - 1} and gave none`);
      }
      const parsed = readZohoPage(body);
      if (parsed.errorCode) {
        throw new Error(`Zoho ${module} list failed: ${parsed.errorCode}`);
      }
      // Not a record list. Reading it as an empty one would pass off part of
      // the list, or none of it, as all of it.
      if (parsed.emptyShape) {
        console.warn("[zoho] list returned no rows", { module, keys: parsed.emptyShape });
        throw new Error(`Zoho ${module} list was not a record list on page ${page}`);
      }
      if (!pageToken && parsed.page !== undefined && parsed.page !== page) {
        throw new Error(`Zoho ${module} list gave page ${parsed.page} for page ${page}`);
      }
      // Part of a list must not pass for all of it.
      if (parsed.malformed) {
        throw new Error(`Zoho ${module} list had ${parsed.malformed} on page ${page}`);
      }
      if (page > 1 && parsed.rows.length === 0) {
        throw new Error(`Zoho ${module} list promised more than page ${page - 1} and gave none`);
      }
      const before = rows.size;
      for (const row of parsed.rows) rows.set(String(row.id).trim(), row);
      // The same records or the same token again: this is not the page that was
      // promised, so the list is not whole even when it says it ends here.
      const token = parsed.nextPageToken;
      if (
        (rows.size === before && (page > 1 || parsed.more)) ||
        (token && seenTokens.has(token))
      ) {
        throw new Error(`Zoho ${module} list did not move past page ${page}`);
      }
      if (!parsed.more) return [...rows.values()];
      if (token) seenTokens.add(token);
      else if (page >= PAGES_WITHOUT_TOKEN) {
        throw new Error(`Zoho ${module} list gave no way past page ${page}`);
      }
      pageToken = token;
    }
    // Say so rather than pass off part of the list as all of it.
    throw new Error(
      `Zoho ${module} has more records than can be listed (${MAX_PAGES * PER_PAGE})`,
    );
  }

  private async crmRequest(path: string, init: RequestInit = {}): Promise<unknown> {
    return withRateLimit("ZOHO", () =>
      retryWithExponentialBackoff(async () => {
        const tokens = await this.tokens();
        if (!tokens.accessToken) throw new Error("No access token available");
        const fresh = await this.ensureFreshToken(tokens);
        const binding = await this.binding();
        const headers = new Headers(init.headers);
        headers.set("Authorization", `Zoho-oauthtoken ${fresh}`);
        headers.set("Accept", "application/json");
        const response = await fetch(`${binding.apiDomain}/crm/v6${path}`, {
          ...init,
          headers,
          signal: AbortSignal.timeout(15000),
        });
        if (response.status === 204) return null;
        const raw = await response.text();
        if (!response.ok) {
          const safe = redactSecrets(raw).slice(0, 300);
          await this.noteError(`Zoho API ${response.status}${safe ? `: ${safe}` : ""}`);
          throw httpFailure(`Zoho API request failed: ${response.status}`, response.status);
        }
        // 204 is how Zoho says there are none. This says nothing at all.
        if (!raw.trim()) throw new Error("Zoho API returned an empty answer");
        let answer: unknown;
        try {
          answer = JSON.parse(raw);
        } catch {
          throw new Error("Zoho API returned a non-JSON body");
        }
        if (answer === null) throw new Error("Zoho API returned an empty answer");
        return answer;
      }, DEFAULT_RETRY_OPTIONS),
    );
  }

  private async ensureFreshToken(tokens: {
    accessToken: string | null;
    refreshToken: string | null;
    tokenExpiresAt: Date | null;
    isExpired: boolean;
  }): Promise<string> {
    const fiveMinutes = 5 * 60 * 1000;
    const needsRefresh =
      tokens.isExpired ||
      (tokens.tokenExpiresAt != null && tokens.tokenExpiresAt.getTime() - Date.now() < fiveMinutes);
    if (!needsRefresh) return tokens.accessToken || "";
    if (!tokens.refreshToken) throw new Error("No refresh token available");
    await this.refreshAccessToken();
    const next = await this.tokens();
    if (!next.accessToken) throw new Error("Failed to refresh access token");
    return next.accessToken;
  }

  private async binding(): Promise<ZohoBinding> {
    const integration = await prisma.integration.findUnique({
      where: { id: this.integrationId },
      select: {
        userId: true,
        workspaceId: true,
        tenantId: true,
        companyId: true,
        provider: true,
        name: true,
        icon: true,
        config: true,
        realmId: true,
        tokenExpiresAt: true,
      },
    });
    if (!integration || !isOAuthIntegration(integration, "ZOHO")) {
      throw new Error("Invalid Zoho integration");
    }
    // Where to send the tokens, and whose records they are, is this one's.
    this.forConnection(integration.config);
    const region = resolveZohoRegion({
      apiDomain: integration.tenantId,
      companyId: integration.companyId,
    });
    return {
      region,
      apiDomain: allowApiDomain(integration.tenantId) ?? apiDomainForRegion(region),
      userId: integration.userId,
      workspaceId: integration.workspaceId ?? null,
    };
  }

  private async readTokenResponse(response: Response): Promise<
    | {
        access_token: string;
        refresh_token?: string;
        expires_in?: number;
        token_type?: string;
        api_domain?: string;
      }
    | { error: true; terminal: boolean; status: number }
  > {
    const raw = await response.text();
    let parsed: Record<string, unknown> = {};
    try {
      const json = raw ? JSON.parse(raw) : {};
      if (json && typeof json === "object") parsed = json as Record<string, unknown>;
    } catch {
      parsed = {};
    }
    const errorCode = typeof parsed.error === "string" ? parsed.error : "";
    if (!response.ok || errorCode || typeof parsed.access_token !== "string") {
      const terminal =
        response.status === 401 ||
        response.status === 403 ||
        /invalid_grant|invalid_code|invalid_client/i.test(errorCode || raw);
      return { error: true, terminal, status: terminal ? 400 : response.status || 500 };
    }
    return {
      access_token: parsed.access_token,
      refresh_token: typeof parsed.refresh_token === "string" ? parsed.refresh_token : undefined,
      expires_in: typeof parsed.expires_in === "number" ? parsed.expires_in : undefined,
      token_type: typeof parsed.token_type === "string" ? parsed.token_type : undefined,
      api_domain: typeof parsed.api_domain === "string" ? parsed.api_domain : undefined,
    };
  }
}

export async function createZohoClient(integrationId: string): Promise<ZohoClient> {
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
      tokenExpiresAt: true,
    },
  });
  if (!integration || !isOAuthIntegration(integration, "ZOHO")) {
    throw new Error("Invalid Zoho integration");
  }
  return new ZohoClient(integrationId);
}
