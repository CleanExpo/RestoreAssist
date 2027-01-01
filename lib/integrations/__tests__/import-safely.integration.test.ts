/**
 * What an import or a sync must refuse, and what must not get lost, against a
 * real database. Runs only when DATABASE_URL is set.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const ids = vi.hoisted(() => ({ user: "", integration: "" }));
vi.mock("next-auth", () => ({
  getServerSession: async () => ({ user: { id: ids.user, role: "ADMIN" } }),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/integrations/zoho/queue", () => ({ scheduleZohoCustomerPush: vi.fn() }));
// More sign-ins than one address may make in a quarter of an hour.
vi.mock("@/lib/rate-limiter", async (load) => ({
  ...(await load<typeof import("@/lib/rate-limiter")>()),
  applyRateLimit: async () => null,
}));

import { prisma } from "@/lib/prisma";
import * as clientsRoute from "@/app/api/integrations/oauth/[provider]/clients/route";
import * as jobsRoute from "@/app/api/integrations/oauth/[provider]/jobs/route";
import { POST as syncNow } from "@/app/api/integrations/oauth/[provider]/sync/route";
import { POST as createClient } from "@/app/api/clients/route";
import { PUT as saveClient } from "@/app/api/clients/[id]/route";
import { PUT as saveReport } from "@/app/api/reports/[id]/route";
import { PATCH as saveSection } from "@/app/api/reports/[id]/sections/route";
import { canCreateReport, deductCreditsAndTrackUsage, getUserReportLimits } from "@/lib/report-limits";
import { MYOBClient } from "@/lib/integrations/myob/client";
import { QuickBooksClient } from "@/lib/integrations/quickbooks/client";
import { ServiceM8Client } from "@/lib/integrations/servicem8/client";
import { ZohoClient } from "@/lib/integrations/zoho/client";
import { rememberSentDeal } from "@/lib/integrations/zoho/sent-out";
import { GET as finishConnecting } from "@/app/api/integrations/oauth/[provider]/callback/route";
import { ownRecords } from "@/lib/auth/own-records";
import { disconnectIntegration, generateOAuthState, getTokens } from "@/lib/integrations/oauth-handler";
import { changeCompany, readMarks } from "@/lib/integrations/synced-marks";
import { newConnection, readConnection } from "@/lib/integrations/connection";
import { syncNIRJobToServiceM8 } from "@/lib/integrations/servicem8/nir-sync";
import { POST as disconnectNow } from "@/app/api/integrations/oauth/[provider]/disconnect/route";
import { unimportedPage } from "@/lib/integrations/unimported";
import type { ExternalClientData, ExternalJobData } from "@/lib/integrations/base-client";

const S = `safely-${Date.now().toString(36)}`;
type Kind = "clients" | "jobs";
const URL_BASE = "http://localhost/api/integrations/oauth";
const at = (provider: string) => ({ params: Promise.resolve({ provider }) });
const routeOf = (kind: Kind) => (kind === "clients" ? clientsRoute : jobsRoute);

const rowOf = async (kind: Kind, externalId: string) => {
  const where = { integrationId: ids.integration, externalId };
  return kind === "clients"
    ? prisma.externalClient.findFirstOrThrow({ where })
    : prisma.externalJob.findFirstOrThrow({ where });
};
/** What a page shown now says its list is from. */
const shownConnection = async () =>
  readConnection((await prisma.integration.findUniqueOrThrow({ where: { id: ids.integration } })).config).id ?? "";
const sendRows = async (kind: Kind, rows: Record<string, string>, extra: object = {}, provider = "servicem8") => {
  const connection = await shownConnection();
  const res = await routeOf(kind).POST(
    new NextRequest(`${URL_BASE}/${provider}/${kind}`, {
      method: "POST",
      body: JSON.stringify({
        ...(kind === "clients" ? { clientIds: Object.keys(rows) } : { jobIds: Object.keys(rows), jobType: "WATER" }),
        rows,
        connection,
        ...extra,
      }),
    }),
    at(provider),
  );
  return { status: res.status, ...(await res.json()) };
};
const send = async (kind: Kind, externalId: string, extra: object = {}, provider = "servicem8") =>
  sendRows(kind, { [externalId]: (await rowOf(kind, externalId)).id }, extra, provider);
const offered = async (kind: Kind) => {
  const res = await routeOf(kind).GET(new NextRequest(`${URL_BASE}/servicem8/${kind}?unimported=1`), at("servicem8"));
  return ((await res.json())[kind] as Array<{ externalId: string }>).map((row) => row.externalId).sort();
};

const sync = async (rows: { clients?: ExternalClientData[]; jobs?: ExternalJobData[] }) => {
  const client = new ServiceM8Client(ids.integration);
  if (rows.clients) {
    vi.spyOn(client, "fetchClients").mockResolvedValue(rows.clients);
    await client.syncClients();
  }
  if (rows.jobs) {
    vi.spyOn(client, "fetchJobs").mockResolvedValue(rows.jobs);
    await client.syncJobs();
  }
  return client;
};
const person = (externalId: string, name = externalId, more: object = {}) => ({
  externalId,
  name,
  email: `${externalId}@example.com`,
  rawData: {},
  ...more,
});
const job = (externalId: string, clientExternalId?: string) => ({
  externalId,
  title: externalId,
  clientExternalId,
  rawData: {},
});
const reportOf = async (externalId: string) => {
  const row = await prisma.externalJob.findFirstOrThrow({ where: { integrationId: ids.integration, externalId } });
  return prisma.report.findUniqueOrThrow({
    where: { id: row.claimId! },
    select: { id: true, clientName: true, clientId: true, propertyAddress: true },
  });
};
const connectTo = (companyId: string | null) =>
  prisma.integration.update({ where: { id: ids.integration }, data: { companyId } });
/** Holds a change open while `act` begins, then saves it. */
async function meanwhile<T>(
  change: (tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0]) => Promise<unknown>,
  act: () => Promise<T>,
): Promise<T> {
  let begun!: Promise<T>;
  await prisma.$transaction(async (tx) => {
    await change(tx);
    begun = act();
    await new Promise((resolve) => setTimeout(resolve, 300));
  });
  return begun;
}

describe.skipIf(!process.env.DATABASE_URL)("importing safely", () => {
  beforeAll(async () => {
    const user = await prisma.user.create({
      data: { email: `${S}@test.local`, role: "ADMIN", subscriptionStatus: "ACTIVE", monthlyResetDate: new Date(Date.now() + 86_400_000) },
    });
    ids.user = user.id;
  });
  beforeEach(async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const made = await prisma.integration.create({
      data: { userId: ids.user, provider: "SERVICEM8", name: "ServiceM8", status: "CONNECTED", companyId: "first" },
    });
    ids.integration = made.id;
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await prisma.report.deleteMany({ where: { userId: ids.user } });
    await prisma.historicalJob.deleteMany({ where: { tenantId: ids.user } });
    await prisma.integration.deleteMany({ where: { userId: ids.user } });
    await prisma.client.deleteMany({ where: { userId: ids.user } });
  });
  afterAll(async () => {
    if (ids.user) await prisma.user.delete({ where: { id: ids.user } });
  });

  describe("when the connection is given to another company", () => {
    it("keeps the two companies' records apart, though their numbers are the same", async () => {
      await sync({ clients: [person("7", "First Ann", { email: "first@example.com" })], jobs: [job("7", "7")] });
      await send("clients", "7");
      const old = { client: (await rowOf("clients", "7")).id, job: (await rowOf("jobs", "7")).id };
      await connectTo("second");
      await sync({ clients: [person("7", "Second Bob", { email: "second@example.com" })], jobs: [job("7", "7")] });

      // Ticked while the first company was still connected.
      const stale = await sendRows("jobs", { "7": old.job });
      expect(stale).toMatchObject({ status: 422, imported: 0, failed: 1 });
      expect(stale.errors[0].error).toMatch(/out of date/);
      expect(await prisma.report.count({ where: { userId: ids.user } })).toBe(0);

      const bob = await rowOf("clients", "7");
      expect(bob).toMatchObject({ name: "Second Bob", contactId: null });
      expect(await send("jobs", "7")).toMatchObject({ imported: 1 });
      expect(await reportOf("7")).toMatchObject({ clientName: "Second Bob", clientId: null });

      // Back again: the first company's customer is still linked.
      await connectTo("first");
      await sync({ clients: [person("7", "First Ann", { email: "first@example.com" })] });
      expect(await rowOf("clients", "7")).toMatchObject({ id: old.client, contactId: expect.any(String) });
    });

    it("keeps nothing from a sync that began with the company before", async () => {
      const client = new ServiceM8Client(ids.integration);
      vi.spyOn(client, "fetchClients").mockImplementation(async () => {
        await connectTo("second");
        return [person("1")];
      });
      await expect(client.syncClients()).rejects.toThrow(/connection changed/);
      expect(await prisma.externalClient.count({ where: { integrationId: ids.integration } })).toBe(0);
    });

    it("refuses what is chosen once it is disconnected", async () => {
      await sync({ clients: [person("ann")], jobs: [job("a")] });
      await prisma.integration.update({ where: { id: ids.integration }, data: { status: "DISCONNECTED" } });
      for (const [kind, id] of [["clients", "ann"], ["jobs", "a"]] as const) {
        expect((await send(kind, id)).status).toBe(409);
      }
      expect(await prisma.client.count({ where: { userId: ids.user } })).toBe(0);
    });
  });

  describe("when it is connected again", () => {
    /** What ServiceM8 answers to a request for credentials. */
    let credentials: (grant: string | null) => Promise<Response>;
    const granted = (token: string) =>
      new Response(JSON.stringify({ access_token: token, refresh_token: `${token}-next`, expires_in: 3600 }));
    beforeEach(async () => {
      vi.stubEnv("SERVICEM8_CLIENT_ID", "synthetic");
      vi.stubEnv("SERVICEM8_CLIENT_SECRET", "synthetic");
      vi.stubEnv("CREDENTIAL_ENCRYPTION_KEY", "ab".repeat(32));
      credentials = async () => granted("new");
      vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) =>
        credentials(new URLSearchParams(String(init?.body)).get("grant_type")),
      );
      await connectTo(null);
    });
    afterEach(() => {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    });
    const connectAgain = async () => {
      const state = await generateOAuthState(ids.user, "SERVICEM8", { integrationId: ids.integration });
      const res = await finishConnecting(
        new NextRequest(`${URL_BASE}/servicem8/callback?code=c&state=${state}`),
        at("servicem8"),
      );
      return res.headers.get("location");
    };
    const listed = async () => {
      const res = await clientsRoute.GET(
        new NextRequest(`${URL_BASE}/servicem8/clients?unimported=1`),
        at("servicem8"),
      );
      return res.json();
    };

    it("offers and imports nothing until that connection has been synced", async () => {
      await sync({ clients: [person("ann")], jobs: [job("a", "ann")] });
      const before = await listed();
      expect(await connectAgain()).toContain("success=connected");
      const after = await listed();
      expect(after).toMatchObject({ clients: [], pagination: { total: 0 } });
      expect(after.connection).not.toBe(before.connection);
      for (const [kind, id] of [["clients", "ann"], ["jobs", "a"]] as const) {
        expect(await send(kind, id)).toMatchObject({ imported: 0, failed: 1 });
      }
      await sync({ clients: [person("ann")], jobs: [job("a", "ann")] });
      expect(await offered("clients")).toEqual(["ann"]);
      expect(await send("jobs", "a")).toMatchObject({ imported: 1 });
    });

    it("stays the connection it was when connecting fails", async () => {
      await sync({ clients: [person("ann")] });
      credentials = async () => new Response("no", { status: 400 });
      expect(await connectAgain()).toContain("error=");
      expect(await offered("clients")).toEqual(["ann"]);
      expect(await send("clients", "ann")).toMatchObject({ imported: 1 });
    });

    it("does not put credentials it renewed over newer ones", async () => {
      await connectAgain();
      let reconnected = false;
      credentials = async (grant) => {
        if (grant !== "refresh_token") return granted("newest");
        await connectAgain();
        reconnected = true;
        return granted("renewed");
      };
      await expect(new ServiceM8Client(ids.integration).refreshAccessToken()).rejects.toThrow(/connection changed/);
      expect(reconnected).toBe(true);
      expect((await getTokens(ids.integration, "SERVICEM8")).accessToken).toBe("newest");
    });

    /** Answers the first request only once `meantime` is done. */
    const late = (meantime: () => Promise<unknown>, answer: () => Response) => {
      let first = true;
      credentials = async () => {
        if (!first) return granted("newest");
        first = false;
        await meantime();
        return answer();
      };
    };
    const now = () => getTokens(ids.integration, "SERVICEM8");
    const status = async () =>
      (await prisma.integration.findUniqueOrThrow({ where: { id: ids.integration } })).status;

    it("keeps the newest sign-in when an older one is answered after it", async () => {
      late(connectAgain, () => granted("older"));
      expect(await connectAgain()).toContain("error=connection_changed");
      expect((await now()).accessToken).toBe("newest");
      expect(await status()).toBe("CONNECTED");
    });

    it("does not connect what was disconnected during the sign-in", async () => {
      await connectAgain();
      late(() => disconnectIntegration(ids.integration, "SERVICEM8"), () => granted("older"));
      expect(await connectAgain()).toContain("error=");
      expect(await status()).toBe("DISCONNECTED");
    });

    it.each([
      ["refused for good", 400, "invalid_grant"],
      ["failed", 503, "try later"],
    ])("leaves the newest connection alone when renewing an older one is %s", async (_, code, text) => {
      await connectAgain();
      const older = new ServiceM8Client(ids.integration);
      late(connectAgain, () => new Response(text, { status: code }));
      await expect(older.refreshAccessToken()).rejects.toThrow(/connection changed/);
      expect(await status()).toBe("CONNECTED");
      expect((await now()).accessToken).toBe("newest");
    });

    it("uses the tokens another request renewed meanwhile", async () => {
      await connectAgain();
      late(() => new ServiceM8Client(ids.integration).refreshAccessToken(), () => granted("older"));
      await new ServiceM8Client(ids.integration).refreshAccessToken();
      expect((await now()).accessToken).toBe("newest");
      late(() => new ServiceM8Client(ids.integration).refreshAccessToken(), () => new Response("invalid_grant", { status: 400 }));
      await new ServiceM8Client(ids.integration).refreshAccessToken();
      expect(await status()).toBe("CONNECTED");
    });

    it("deletes nothing of a connection made since", async () => {
      await connectAgain();
      const held = await now();
      await connectAgain();
      await sync({ clients: [person("ann")], jobs: [job("a")] });
      await expect(
        disconnectIntegration(ids.integration, "SERVICEM8", { held, deleteData: true }),
      ).rejects.toThrow(/connection changed/);
      expect(await status()).toBe("CONNECTED");
      expect(await offered("clients")).toEqual(["ann"]);
      await disconnectIntegration(ids.integration, "SERVICEM8", { deleteData: true });
      expect(await prisma.externalClient.count({ where: { integrationId: ids.integration } })).toBe(0);
    });

    it("reads the two lists of one sync from one connection", async () => {
      await connectAgain();
      const client = await sync({ clients: [person("ann")] });
      await connectAgain();
      vi.spyOn(client, "fetchJobs").mockResolvedValue([job("a")]);
      await expect(client.syncJobs()).rejects.toThrow(/connection changed/);
      expect(await prisma.externalJob.count({ where: { integrationId: ids.integration } })).toBe(0);
    });

    it("gives a job to nobody of an earlier connection until they are synced again", async () => {
      await sync({ clients: [person("ann"), person("bob")], jobs: [job("a", "ann")] });
      await send("clients", "ann");
      await sync({ clients: [person("bob")] });
      await connectAgain();
      // Only the jobs, and one of them names somebody who was gone before.
      await sync({ jobs: [job("a", "ann"), job("b", "bob")] });
      for (const id of ["a", "b"]) {
        const refused = await send("jobs", id);
        expect(refused).toMatchObject({ imported: 0, failed: 1 });
        expect(refused.errors[0].error).toMatch(/^Its customer/);
      }
      await sync({ clients: [person("ann"), person("bob")] });
      expect(await send("jobs", "a")).toMatchObject({ imported: 1 });
    });

    it("does not link a report to somebody of an earlier connection", async () => {
      await sync({ clients: [person("ann")], jobs: [job("a")] });
      await send("clients", "ann");
      await send("jobs", "a");
      await connectAgain();
      await sync({ jobs: [job("a", "ann")] });
      expect((await reportOf("a")).clientId).toBeNull();
      await sync({ clients: [person("ann")] });
      expect((await reportOf("a")).clientId).toBeTruthy();
    });

    it("refuses what was ticked on an earlier connection", async () => {
      await sync({ clients: [person("ann")], jobs: [job("a")] });
      const { connection } = await listed();
      await connectAgain();
      await sync({ clients: [person("ann")], jobs: [job("a")] });
      for (const [kind, id] of [["clients", "ann"], ["jobs", "a"]] as const) {
        expect((await send(kind, id, { connection })).status).toBe(409);
        // A page from before it was said.
        expect((await send(kind, id, { connection: undefined })).status).toBe(409);
        expect(await send(kind, id, { connection: (await listed()).connection })).toMatchObject({ imported: 1 });
      }
    });

    it.each([
      ["neither list", { syncClients: false, syncJobs: false }],
      ["words for yes or no", { syncClients: "false" }],
    ])("does not sync when asked for %s", async (_, body) => {
      await connectAgain();
      const res = await syncNow(
        new NextRequest(`${URL_BASE}/servicem8/sync`, { method: "POST", body: JSON.stringify(body) }),
        at("servicem8"),
      );
      expect(res.status).toBe(400);
      const { lastSyncAt } = await prisma.integration.findUniqueOrThrow({ where: { id: ids.integration } });
      expect(lastSyncAt).toBeNull();
    });

    it("connects no MYOB or QuickBooks company it was not told of", async () => {
      vi.stubEnv("MYOB_CLIENT_ID", "synthetic").stubEnv("MYOB_CLIENT_SECRET", "synthetic");
      vi.stubEnv("QUICKBOOKS_CLIENT_ID", "synthetic").stubEnv("QUICKBOOKS_CLIENT_SECRET", "synthetic");
      const before = (provider: "MYOB" | "QUICKBOOKS", name: string) =>
        prisma.integration.update({
          where: { id: ids.integration },
          data: { provider, name, status: "CONNECTED", tenantId: "first", realmId: "first", companyId: null },
        });
      for (const files of [new Response("down", { status: 503 }), Response.json([])]) {
        const row = await before("MYOB", "MYOB");
        vi.stubGlobal("fetch", async (url: string) => (url.includes("accountright") ? files : granted("new")));
        await expect(new MYOBClient(ids.integration).exchangeCodeForTokens("c", "r")).rejects.toThrow(/company file/);
        expect(await prisma.integration.findUniqueOrThrow({ where: { id: ids.integration } })).toMatchObject({
          tenantId: "first", accessToken: row.accessToken, config: row.config,
        });
      }
      await before("QUICKBOOKS", "QuickBooks");
      vi.stubGlobal("fetch", async () => granted("new"));
      const client = new QuickBooksClient(ids.integration);
      await expect(client.exchangeCodeForTokens("c", "r")).rejects.toThrow(/company was not named/);
      await client.exchangeCodeForTokens("c", "r", undefined, { realmId: "second" });
      expect(await prisma.integration.findUniqueOrThrow({ where: { id: ids.integration } })).toMatchObject({
        realmId: "second", status: "CONNECTED",
      });
    });

    it("asks for one file when a MYOB sign-in opens several", async () => {
      vi.stubEnv("MYOB_CLIENT_ID", "synthetic").stubEnv("MYOB_CLIENT_SECRET", "synthetic");
      const file = (Id: string) => ({ Id, Uri: `https://elsewhere.example/${Id}` });
      vi.stubGlobal("fetch", async (url: string) =>
        url.includes("accountright") ? Response.json([file("one"), file("two")]) : granted("new"));
      const connect = (businessId?: string) =>
        new MYOBClient(ids.integration).exchangeCodeForTokens("c", "r", undefined, { businessId });
      const row = () => prisma.integration.findUniqueOrThrow({ where: { id: ids.integration } });
      await prisma.integration.update({
        where: { id: ids.integration },
        data: { provider: "MYOB", name: "MYOB", tenantId: "elsewhere", companyId: null },
      });
      await expect(connect()).rejects.toThrow(/^Multiple MYOB/);
      await expect(connect("three")).rejects.toThrow(/did not have the one/);
      expect((await row()).tenantId).toBe("elsewhere");
      await connect("TWO");
      expect((await row()).tenantId).toBe("two");
      await connect();
      expect((await row()).tenantId).toBe("two");
    });

    it("does not connect again by a sign-in begun before it was disconnected", async () => {
      vi.stubEnv("SERVICEM8_CLIENT_ID", "synthetic").stubEnv("SERVICEM8_CLIENT_SECRET", "synthetic");
      vi.stubGlobal("fetch", async () => granted("late"));
      const state = await generateOAuthState(ids.user, "SERVICEM8", { integrationId: ids.integration });
      await new Promise((resolve) => setTimeout(resolve, 5));
      await disconnectIntegration(ids.integration, "SERVICEM8");
      const finish = (nonce: string) =>
        finishConnecting(new NextRequest(`${URL_BASE}/servicem8/callback?code=c&state=${nonce}`), at("servicem8"));
      expect((await finish(state)).headers.get("location")).toContain("error=connection_changed");
      const row = () => prisma.integration.findUniqueOrThrow({ where: { id: ids.integration } });
      expect(await row()).toMatchObject({ status: "DISCONNECTED", accessToken: null });
      await new Promise((resolve) => setTimeout(resolve, 5));
      const again = await generateOAuthState(ids.user, "SERVICEM8", { integrationId: ids.integration });
      await finish(again);
      expect((await row()).status).toBe("CONNECTED");
    });

    it("takes what was still coming in while it was connected again for the earlier one's", async () => {
      vi.stubEnv("SERVICEM8_CLIENT_ID", "synthetic").stubEnv("SERVICEM8_CLIENT_SECRET", "synthetic");
      vi.stubGlobal("fetch", async () => granted("new"));
      let keptAt = new Date(0);
      await meanwhile(
        async (tx) => {
          await tx.$queryRaw`SELECT "id" FROM "Integration" WHERE "id" = ${ids.integration} FOR SHARE`;
          await new Promise((resolve) => setTimeout(resolve, 250));
          keptAt = new Date();
        },
        () => new ServiceM8Client(ids.integration).exchangeCodeForTokens("c", "r"),
      );
      const { config } = await prisma.integration.findUniqueOrThrow({ where: { id: ids.integration } });
      expect(readConnection(config).since!.getTime()).toBeGreaterThan(keptAt.getTime());
    });

    it("sends a job to no business but the one it was for", async () => {
      await connectAgain();
      const { config } = await prisma.integration.findUniqueOrThrow({ where: { id: ids.integration } });
      const sent: string[] = [];
      vi.stubGlobal("fetch", async (url: string) => {
        sent.push(url);
        await prisma.integration.update({ where: { id: ids.integration }, data: { config: newConnection() } });
        return Response.json({ uuid: "made" });
      });
      const item = { description: "Extract", quantity: 1, unitPriceExGST: 100, category: "Labour" };
      const payload = { clientName: "Ann", inspectionDate: new Date(), scopeItems: [item], totalExGST: 1, totalIncGST: 1 } as never;
      await expect(syncNIRJobToServiceM8(ids.integration, payload, config)).rejects.toThrow(/connection changed/);
      expect(sent).toHaveLength(1);
      await expect(syncNIRJobToServiceM8(ids.integration, payload, config)).rejects.toThrow(/connection changed/);
      expect(sent).toHaveLength(1);
      expect(await prisma.integrationSyncLog.count({ where: { integrationId: ids.integration } })).toBe(0);
    });

    it("says what ServiceM8 did not take with a job", async () => {
      await connectAgain();
      vi.stubGlobal("fetch", async (url: string) =>
        url.endsWith("job.json") ? Response.json({ uuid: "made" }) : new Response("busy", { status: 503 }));
      const item = { description: "Extract", quantity: 1, unitPriceExGST: 100, category: "Labour" };
      const { unsent } = await syncNIRJobToServiceM8(ids.integration, {
        clientName: "Ann", inspectionDate: new Date(), scopeItems: [item], totalExGST: 1, totalIncGST: 1,
      } as never);
      expect(unsent).toMatch(/Extract, the summary note/);
      expect(await prisma.integrationSyncLog.findFirstOrThrow({ where: { integrationId: ids.integration } })).toMatchObject({
        status: "PARTIAL", errorMessage: unsent,
      });
    });

    it("stays disconnected when a sync was still running", async () => {
      await connectAgain();
      vi.spyOn(ServiceM8Client.prototype, "fetchClients").mockImplementation(async () => {
        await disconnectIntegration(ids.integration, "SERVICEM8");
        return [person("ann")];
      });
      const res = await syncNow(
        new NextRequest(`${URL_BASE}/servicem8/sync`, { method: "POST", body: "{}" }),
        at("servicem8"),
      );
      expect(res.status).toBe(409);
      expect(await prisma.integration.findUniqueOrThrow({ where: { id: ids.integration } })).toMatchObject({
        status: "DISCONNECTED",
        accessToken: null,
      });
      expect(await prisma.externalClient.count({ where: { integrationId: ids.integration } })).toBe(0);
    });

    it("imports no more once it is disconnected", async () => {
      await sync({ clients: [person("ann")], jobs: [job("a")] });
      const cut = (tx: { integration: { update: typeof prisma.integration.update } }, status: "CONNECTED" | "DISCONNECTED") =>
        tx.integration.update({ where: { id: ids.integration }, data: { status } });
      for (const [kind, id] of [["clients", "ann"], ["jobs", "a"]] as const) {
        const refused = await meanwhile((tx) => cut(tx, "DISCONNECTED"), () => send(kind, id));
        expect(refused).toMatchObject({ imported: 0, failed: 1 });
        expect(refused.errors[0].error).toMatch(/connection changed/);
        await cut(prisma, "CONNECTED");
      }
      expect(await prisma.report.count({ where: { userId: ids.user } })).toBe(0);
    });

    it("puts away what it cannot say the company of", async () => {
      await prisma.integration.update({
        where: { id: ids.integration },
        data: { provider: "QUICKBOOKS", name: "QuickBooks" },
      });
      await prisma.externalClient.create({
        data: { integrationId: ids.integration, externalId: "7", name: "From before", rawData: {} },
      });
      await prisma.$transaction((tx) =>
        changeCompany(tx, { id: ids.integration, provider: "QUICKBOOKS" }, null, "realm"),
      );
      expect(
        await prisma.externalClient.count({ where: { integrationId: ids.integration, externalId: "7" } }),
      ).toBe(0);
      expect(await prisma.externalClient.count({ where: { integrationId: ids.integration } })).toBe(1);
    });
  });

  it("reads the list again before it takes one for gone", async () => {
    await sync({ clients: [person("ann"), person("bob"), person("cat")] });
    const client = new ServiceM8Client(ids.integration);
    // Somebody left and others joined between two pages: as many as it says.
    const read = vi.spyOn(client, "fetchClients")
      .mockResolvedValueOnce([person("cat"), person("dan")])
      .mockResolvedValue([person("bob"), person("cat"), person("dan")]);
    await client.syncClients();
    expect(read).toHaveBeenCalledTimes(3);
    expect(readMarks((await rowOf("clients", "bob")).rawData).gone).toBe(false);
    expect(readMarks((await rowOf("clients", "ann")).rawData).gone).toBe(true);
    // Gone already, so it is not looked for each time.
    read.mockClear();
    await client.syncClients();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("does not import a job for nobody when its customer could not be kept", async () => {
    await sync({ clients: [person("bob"), person("ann", "a\0b")], jobs: [job("a", "ann")] });
    const refused = await send("jobs", "a");
    expect(refused).toMatchObject({ imported: 0, failed: 1 });
    expect(refused.errors[0].error).toMatch(/^Its customer/);
    await sync({ clients: [person("bob"), person("ann", "Ann")] });
    expect(await send("jobs", "a")).toMatchObject({ imported: 1 });
    expect((await reportOf("a")).clientName).toBe("Ann");
  });

  it("gives a job no name from a customer who is gone", async () => {
    await sync({ clients: [person("ann", "Ann")], jobs: [job("a", "ann")] });
    await sync({ clients: [] });
    await send("jobs", "a");
    expect((await reportOf("a")).clientName).toBe("To be completed");
    await sync({ clients: [person("ann", "Ann")] });
    expect((await reportOf("a")).clientName).toBe("Ann");
  });

  it("does not disconnect, delete or sync on words that are not an answer", async () => {
    const post = (path: string, body: string) =>
      new NextRequest(`${URL_BASE}/servicem8/${path}`, { method: "POST", body });
    await sync({ clients: [person("ann")] });
    await prisma.integration.update({
      where: { id: ids.integration },
      data: { accessToken: "synthetic", refreshToken: "synthetic" },
    });
    expect((await disconnectNow(post("disconnect", '{"deleteData":"false"}'), at("servicem8"))).status).toBe(400);
    for (const body of ["{", "[]", "1"]) expect((await syncNow(post("sync", body), at("servicem8"))).status).toBe(400);
    expect(await rowOf("clients", "ann")).toBeTruthy();
  });

  it("finds an email kept with any space around it", async () => {
    await prisma.client.create({ data: { userId: ids.user, name: "ann", email: "\u2003ann@example.com" } });
    await sync({ clients: [person("ann")] });
    await send("clients", "ann");
    expect(await prisma.client.count({ where: { userId: ids.user } })).toBe(1);
  });

  it("leaves what was not sent of a client as it is", async () => {
    const { id } = await prisma.client.create({
      data: { userId: ids.user, name: "Ann", email: "ann@example.com", phone: "0400 000 000", notes: "Gate code" },
    });
    const res = await saveClient(
      new NextRequest(`http://localhost/api/clients/${id}`, {
        method: "PUT",
        body: JSON.stringify({ phone: "", email: "ann@example.com", loadedEmail: "ann@example.com" }),
      }),
      { params: Promise.resolve({ id }) },
    );
    expect(res.status).toBe(200);
    expect(await prisma.client.findUniqueOrThrow({ where: { id } })).toMatchObject({ name: "Ann", phone: "", notes: "Gate code" });
  });

  it("keeps nothing new from a list that a later sync has replaced", async () => {
    const slow = new ServiceM8Client(ids.integration);
    vi.spyOn(slow, "fetchClients").mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      await sync({ clients: [person("ann")] });
      return [person("ann"), person("never-seen")];
    });
    await slow.syncClients();
    expect(await offered("clients")).toEqual(["ann"]);
    expect(await prisma.externalClient.count({ where: { integrationId: ids.integration } })).toBe(1);
  });

  it("does not pass off old details as read by a later sync that could not read them", async () => {
    await sync({ jobs: [job("a"), job("b")] });
    const slow = new ServiceM8Client(ids.integration);
    vi.spyOn(slow, "fetchJobs").mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      await sync({ jobs: [{ ...job("a"), title: "x\0y" }, job("b")] });
      return [job("a"), job("b")];
    });
    await slow.syncJobs();
    expect(await offered("jobs")).toEqual(["b"]);
  });

  it("gives an imported job the customer it gains, and the one who comes back", async () => {
    await sync({ clients: [person("ann"), person("bob")], jobs: [job("a")] });
    await send("clients", "ann");
    await send("jobs", "a");
    await sync({ jobs: [job("a", "ann")] });
    const ann = await rowOf("clients", "ann");
    expect(await reportOf("a")).toMatchObject({ clientId: ann.contactId, clientName: "ann" });

    await sync({ clients: [person("bob")], jobs: [job("b", "ann")] });
    await send("jobs", "b");
    expect((await reportOf("b")).clientId).toBeNull();
    await sync({ clients: [person("ann"), person("bob")] });
    expect((await reportOf("b")).clientId).toBe(ann.contactId);
  });

  it("does not import a job for a customer the last sync could not read", async () => {
    await sync({ clients: [person("ann"), person("bob")], jobs: [job("a", "ann")] });
    await send("clients", "ann");
    await sync({ clients: [person("ann", "x\0y"), person("bob")] });
    const refused = await send("jobs", "a");
    expect(refused).toMatchObject({ imported: 0, failed: 1 });
    expect(refused.errors[0].error).toMatch(/^Its customer/);
  });

  it("makes its own client for a customer without an email", async () => {
    const numbered = `ext-${ids.integration}-7@client.invalid`;
    const other = await prisma.client.create({ data: { userId: ids.user, name: "Somebody Else", email: numbered } });
    await sync({ clients: [person("7", "Ann", { email: undefined })] });
    expect(await send("clients", "7")).toMatchObject({ imported: 1 });
    const { contactId } = await rowOf("clients", "7");
    expect(contactId).not.toBe(other.id);
    // Theirs from an earlier import is still theirs.
    await prisma.externalClient.updateMany({ where: { integrationId: ids.integration, externalId: "7" }, data: { contactId: null } });
    await prisma.client.delete({ where: { id: contactId! } });
    await prisma.client.update({ where: { id: other.id }, data: { name: "Ann" } });
    await send("clients", "7");
    expect((await rowOf("clients", "7")).contactId).toBe(other.id);
  });

  it("finds a client whose email was kept with a space around it", async () => {
    const { id } = await prisma.client.create({ data: { userId: ids.user, name: "ann", email: " ann@example.com " } });
    await sync({ clients: [person("ann")] });
    expect(await send("clients", "ann")).toMatchObject({ imported: 1 });
    expect((await rowOf("clients", "ann")).contactId).toBe(id);
  });

  it("gives a page and the version of the same moment", async () => {
    await sync({ jobs: [job("a")] });
    const own = await ownRecords(ids.user);
    const page = (act: () => Promise<unknown>) =>
      unimportedPage(
        "jobs",
        ids.integration,
        own,
        { after: null, take: 5 },
        async (tx, rows) => {
          await act();
          return tx.externalJob.findMany({ where: { id: { in: rows } }, take: 5 });
        },
      );
    const still = await page(async () => {});
    const during = await page(() => prisma.externalJob.deleteMany({ where: { integrationId: ids.integration } }));
    expect(during).toMatchObject({ total: 1, version: still.version, rows: [{ externalId: "a" }] });
  });

  it("asks for the row each one was ticked on", async () => {
    await sync({ clients: [person("ann")] });
    expect(await sendRows("clients", { ann: "another-row" })).toMatchObject({ imported: 0, failed: 1 });
  });

  it("does not offer or import one whose new details could not be read", async () => {
    await sync({ jobs: [job("a"), job("b")] });
    await sync({ jobs: [{ ...job("a"), title: "x\0y" }, job("b")] });
    expect(await offered("jobs")).toEqual(["b"]);
    const refused = await send("jobs", "a");
    expect(refused.errors[0].error).toMatch(/last sync could not read it/);
    await sync({ jobs: [job("a"), job("b")] });
    expect(await offered("jobs")).toEqual(["a", "b"]);
  });

  it("saves nothing of a list with a record that has no number", async () => {
    for (const externalId of ["", "  "]) {
      await expect(sync({ clients: [person("ann"), person(externalId, "No number")] })).rejects.toThrow();
      await expect(sync({ jobs: [{ ...job("a"), externalId }] })).rejects.toThrow();
    }
    expect(await prisma.externalClient.count({ where: { integrationId: ids.integration } })).toBe(0);
  });

  it("says what a later sync could not save, when it was that one that counted", async () => {
    const slow = new ServiceM8Client(ids.integration);
    vi.spyOn(slow, "fetchClients").mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      await sync({ clients: [person("ann"), person("bad", "a\0b")] });
      return [person("ann"), person("bad")];
    });
    await slow.syncClients();
    expect(slow.notSaved).toBe(1);
  });

  it("leaves a report alone whose job has since gone to another customer", async () => {
    await sync({ clients: [person("ann"), person("bob")], jobs: [job("a", "ann")] });
    await send("jobs", "a");
    await sync({ jobs: [job("a", "bob")] });
    await prisma.report.update({ where: { id: (await reportOf("a")).id }, data: { clientName: "As typed" } });
    await send("clients", "ann");
    expect(await reportOf("a")).toMatchObject({ clientId: null, clientName: "As typed" });
  });

  it("does not bring back what a later list no longer had", async () => {
    await sync({ clients: [person("ann"), person("bob")] });
    const slow = new ServiceM8Client(ids.integration);
    vi.spyOn(slow, "fetchClients").mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      await sync({ clients: [person("ann")] });
      return [person("ann"), person("bob")];
    });
    await slow.syncClients();
    expect(await offered("clients")).toEqual(["ann"]);
  });

  it("counts for each sync only what that one could not keep", async () => {
    const client = new ServiceM8Client(ids.integration);
    const list = vi.spyOn(client, "fetchClients");
    list.mockResolvedValue([person("one"), person("bad", "a\0b")]);
    await client.syncClients();
    expect(client.notSaved).toBe(1);
    await client.syncClients();
    expect(client.notSaved).toBe(1);
    list.mockResolvedValue([person("one")]);
    await client.syncClients();
    expect(client.notSaved).toBe(0);
  });

  it("gives a job to nobody the other system has since removed", async () => {
    await sync({ clients: [person("ann"), person("bob")], jobs: [job("a", "ann")] });
    await send("clients", "ann");
    await sync({ clients: [person("bob")] });
    expect(await send("jobs", "a")).toMatchObject({ imported: 1 });
    expect(await reportOf("a")).toMatchObject({ clientId: null, clientName: "To be completed" });
  });

  it("gives no owner to the report of a job that is gone", async () => {
    await sync({ clients: [person("ann")], jobs: [job("a", "ann"), job("b")] });
    await send("jobs", "a");
    await sync({ jobs: [job("b")] });
    await send("clients", "ann");
    expect((await reportOf("a")).clientId).toBeNull();
    // Nor when the job itself is asked for again.
    await send("jobs", "a");
    expect((await reportOf("a")).clientId).toBeNull();
  });

  it("fills nothing in from a customer that is gone", async () => {
    await sync({ clients: [person("ann"), person("bob")] });
    await send("clients", "ann");
    await sync({ clients: [person("bob")] });
    await prisma.externalClient.updateMany({ where: { externalId: "ann", integrationId: ids.integration }, data: { phone: "0400" } });
    await send("clients", "ann");
    expect((await prisma.client.findFirstOrThrow({ where: { userId: ids.user } })).phone).toBeNull();
  });

  it("does not take a yes for two people who are no longer the two there are", async () => {
    await prisma.client.create({ data: { userId: ids.user, name: "Ann", email: "one@example.com" } });
    await sync({ clients: [person("1", "Bob", { email: "one@example.com" })] });
    const { match } = (await send("clients", "1")).errors[0];
    expect(match).toMatchObject({ name: "Ann", incoming: "Bob" });
    // Corrected in the other system before the answer.
    await sync({ clients: [person("1", "Bob", { email: "two@example.com" })] });
    expect(await send("clients", "1", { sameAs: { "1": match.proof } })).toMatchObject({ imported: 0, failed: 1 });
    expect(await prisma.client.count({ where: { userId: ids.user } })).toBe(1);
  });

  it("does not say one is here that was deleted meanwhile", async () => {
    await sync({ clients: [person("ann")], jobs: [job("a")] });
    await send("clients", "ann");
    await send("jobs", "a");
    const { contactId } = await prisma.externalClient.findFirstOrThrow({ where: { externalId: "ann", integrationId: ids.integration } });
    const { id: reportId } = await reportOf("a");
    expect(
      await meanwhile((tx) => tx.client.delete({ where: { id: contactId! } }), () => send("clients", "ann")),
    ).toMatchObject({ imported: 1 });
    expect(
      await meanwhile((tx) => tx.report.delete({ where: { id: reportId } }), () => send("jobs", "a")),
    ).toMatchObject({ imported: 1 });
    // So they were made again.
    expect(await prisma.client.count({ where: { userId: ids.user } })).toBe(1);
    expect(await prisma.report.count({ where: { userId: ids.user } })).toBe(1);
  });

  it("does not list which copy it is when this import cannot reach it", async () => {
    await sync({ jobs: [job("a")] });
    await prisma.externalJob.updateMany({ where: { integrationId: ids.integration }, data: { claimId: "somebody-elses" } });
    for (const query of ["", "?unimported=1"]) {
      const res = await jobsRoute.GET(new NextRequest(`${URL_BASE}/servicem8/jobs${query}`), at("servicem8"));
      expect((await res.json()).jobs).toEqual([expect.objectContaining({ externalId: "a", claimId: null })]);
    }
  });

  it("syncs both kinds when it is asked with nothing in particular", async () => {
    await prisma.integration.update({
      where: { id: ids.integration },
      data: { accessToken: "synthetic", refreshToken: "synthetic" },
    });
    vi.spyOn(ServiceM8Client.prototype, "fetchClients").mockResolvedValue([person("ann")]);
    vi.spyOn(ServiceM8Client.prototype, "fetchJobs").mockResolvedValue([job("a")]);
    const res = await syncNow(
      new NextRequest(`${URL_BASE}/servicem8/sync`, { method: "POST", body: "null" }),
      at("servicem8"),
    );
    expect(await res.json()).toMatchObject({ success: true, clientsSynced: 1, jobsSynced: 1 });
  });

  it.each([5, " ", {}])("does not make a client with the name %j", async (name) => {
    const res = await createClient(
      new NextRequest("http://localhost/api/clients", {
        method: "POST",
        body: JSON.stringify({ name, email: "named@example.com" }),
      }),
    );
    expect(res.status).toBe(400);
  });

  describe("counting reports", () => {
    beforeEach(() => account(usual));
    const account = (data: object) => prisma.user.update({ where: { id: ids.user }, data });
    const usual = {
      subscriptionStatus: "ACTIVE" as const,
      subscriptionPlan: null,
      lifetimeAccess: false,
      monthlyReportsUsed: 0,
      monthlyResetDate: new Date(Date.now() + 86_400_000),
    };
    afterEach(() => account(usual));

    it("counts a lifetime plan's jobs, though it is stored as cancelled", async () => {
      await account({ ...usual, subscriptionStatus: "CANCELED", lifetimeAccess: true });
      expect((await canCreateReport(ids.user)).allowed).toBe(true);
      await sync({ jobs: [job("a")] });
      expect(await send("jobs", "a")).toMatchObject({ imported: 1 });
      const { monthlyReportsUsed } = await prisma.user.findUniqueOrThrow({ where: { id: ids.user } });
      expect(monthlyReportsUsed).toBe(1);
    });

    it("does not lose one counted as another request begins the month", async () => {
      await account({ monthlyReportsUsed: 9, monthlyResetDate: new Date(Date.now() - 86_400_000) });
      // Reads the old month, then waits while the first report of the new one is counted.
      const find = prisma.user.findUnique.bind(prisma.user);
      let first = true;
      const spy = vi.spyOn(prisma.user, "findUnique").mockImplementation(((args: never) => {
        const read = find(args);
        const isLimits = "monthlyResetDate" in ((args as { select?: object }).select ?? {});
        if (!first || !isLimits) return read;
        first = false;
        return read.then(async (row: unknown) => {
          await deductCreditsAndTrackUsage(ids.user);
          return row;
        });
      }) as never);
      const limits = await getUserReportLimits(ids.user);
      spy.mockRestore();
      expect((await prisma.user.findUniqueOrThrow({ where: { id: ids.user } })).monthlyReportsUsed).toBe(1);
      expect(limits).toBeTruthy();
    });
  });

  describe("a report and its customer", () => {
    const put = (id: string, body: object) =>
      saveReport(
        new NextRequest(`http://localhost/api/reports/${id}`, { method: "PUT", body: JSON.stringify(body) }),
        { params: Promise.resolve({ id }) },
      );
    const patch = (id: string, data: object, extra: object = {}) =>
      saveSection(
        new NextRequest(`http://localhost/api/reports/${id}/sections`, {
          method: "PATCH",
          body: JSON.stringify({ section: "claim details", data, ...extra }),
        }),
        { params: Promise.resolve({ id }) },
      );
    const linkedReport = async () => {
      await sync({ clients: [person("ann", "Ann")], jobs: [job("a", "ann")] });
      await send("clients", "ann");
      await send("jobs", "a");
      return reportOf("a");
    };

    it("keeps the name of the client it belongs to", async () => {
      const before = await linkedReport();
      expect(before.clientId).toBeTruthy();
      for (const save of [put(before.id, { clientName: "Bob" }), patch(before.id, { clientName: "Bob" })]) {
        expect((await save).status).toBe(409);
      }
      expect(await reportOf("a")).toEqual(before);
      // The client was renamed since, and the report may follow.
      await prisma.client.update({ where: { id: before.clientId! }, data: { name: "Ann Marie" } });
      expect((await put(before.id, { clientName: "Ann Marie" })).status).toBe(200);
      expect((await patch(before.id, { propertyAddress: "2 New St" })).status).toBe(200);
      // A finished one keeps the name it was finished with.
      await prisma.client.update({ where: { id: before.clientId! }, data: { name: "Ann Lee" } });
      await prisma.report.update({ where: { id: before.id }, data: { status: "COMPLETED" } });
      expect((await put(before.id, { clientName: "Ann Lee" })).status).toBe(409);
      expect((await reportOf("a")).clientName).toBe("Ann Marie");
    });

    it("keeps the name on a finished report that has no client record", async () => {
      await sync({ jobs: [job("a")] });
      await send("jobs", "a");
      const { id } = await reportOf("a");
      await prisma.report.update({ where: { id }, data: { status: "COMPLETED" } });
      // It had none yet.
      expect((await put(id, { clientName: "Ann" })).status).toBe(200);
      for (const save of [put(id, { clientName: "Bob" }), patch(id, { clientName: "Bob" })]) {
        expect((await save).status).toBe(409);
      }
      expect((await reportOf("a")).clientName).toBe("Ann");
    });

    it("does not rename a report that is finished meanwhile", async () => {
      const before = await linkedReport();
      await prisma.client.update({ where: { id: before.clientId! }, data: { name: "Ann Marie" } });
      const finish = (tx: { report: { update: typeof prisma.report.update } }) =>
        tx.report.update({ where: { id: before.id }, data: { status: "COMPLETED" } });
      for (const save of [
        () => put(before.id, { clientName: "Ann Marie" }),
        () => patch(before.id, { clientName: "Ann Marie" }),
      ]) {
        expect((await meanwhile(finish, save)).status).toBe(409);
        expect((await reportOf("a")).clientName).toBe("Ann");
        await prisma.report.update({ where: { id: before.id }, data: { status: "DRAFT" } });
      }
    });

    it("leaves what was not sent as somebody else just saved it", async () => {
      const before = await linkedReport();
      await prisma.client.update({ where: { id: before.clientId! }, data: { name: "Ann Marie" } });
      const write = (tx: { report: { update: typeof prisma.report.update } }) =>
        tx.report.update({
          where: { id: before.id },
          data: { technicianFieldReport: "Theirs", propertyAddress: "9 New St", incidentDate: new Date("2026-10-01") },
        });
      expect((await meanwhile(write, () => put(before.id, { clientName: "Ann Marie" }))).status).toBe(200);
      expect(await prisma.report.findUniqueOrThrow({ where: { id: before.id } })).toMatchObject({
        clientName: "Ann Marie",
        technicianFieldReport: "Theirs",
        propertyAddress: "9 New St",
        incidentDate: new Date("2026-10-01"),
      });
    });

    it("does not put an address on a report that has just been given to someone else", async () => {
      await sync({ jobs: [job("a")] });
      await send("jobs", "a");
      const { id, propertyAddress, clientName } = await reportOf("a");
      const other = await prisma.client.create({ data: { userId: ids.user, name: "Other", email: "other@example.com" } });
      const give = (tx: { report: { update: typeof prisma.report.update } }) =>
        tx.report.update({ where: { id }, data: { clientId: other.id, clientName: "Other" } });
      const free = () => prisma.report.update({ where: { id }, data: { clientId: null, clientName } });
      for (const save of [
        () => put(id, { clientName, propertyAddress: "9 Wrong St" }),
        () => patch(id, { clientName, propertyAddress: "9 Wrong St" }),
      ]) {
        expect((await meanwhile(give, save)).status).toBe(409);
        expect((await reportOf("a")).propertyAddress).toBe(propertyAddress);
        await free();
      }
    });
  });

  describe("editing a client", () => {
    const put = (id: string, body: object) =>
      saveClient(
        new NextRequest(`http://localhost/api/clients/${id}`, { method: "PUT", body: JSON.stringify(body) }),
        { params: Promise.resolve({ id }) },
      );

    it("leaves an email alone that somebody else is correcting", async () => {
      const { id } = await prisma.client.create({ data: { userId: ids.user, name: "Ann", email: "typo@example.com" } });
      const correct = (tx: { client: { update: typeof prisma.client.update } }) =>
        tx.client.update({ where: { id }, data: { email: "right@example.com" } });
      expect(
        (await meanwhile(correct, () => put(id, { name: "Ann", email: "typo@example.com", phone: "1" }))).status,
      ).toBe(200);
      expect(await prisma.client.findUniqueOrThrow({ where: { id } })).toMatchObject({ email: "right@example.com", phone: "1" });
    });

    it("does not put back an email that was corrected since the form opened", async () => {
      const { id } = await prisma.client.create({ data: { userId: ids.user, name: "Ann", email: "right@example.com" } });
      const loadedEmail = "typo@example.com";
      expect((await put(id, { name: "Ann", email: "typo@example.com", phone: "1", loadedEmail })).status).toBe(200);
      const read = () => prisma.client.findUniqueOrThrow({ where: { id } });
      expect(await read()).toMatchObject({ email: "right@example.com", phone: "1" });
      expect((await put(id, { name: "Ann", email: "mine@example.com", loadedEmail })).status).toBe(409);
      expect((await put(id, { name: "Ann", email: "mine@example.com", loadedEmail: "right@example.com" })).status).toBe(200);
      expect((await read()).email).toBe("mine@example.com");
    });

    it("finds the client whose email was kept with a tab around it", async () => {
      await prisma.client.create({ data: { userId: ids.user, name: "ann", email: "ann@example.com\t" } });
      await sync({ clients: [person("ann")] });
      await send("clients", "ann");
      expect(await prisma.client.count({ where: { userId: ids.user } })).toBe(1);
    });

    it("does not replace an email that was replaced meanwhile", async () => {
      const { id } = await prisma.client.create({ data: { userId: ids.user, name: "Ann", email: "typo@example.com" } });
      const correct = (tx: { client: { update: typeof prisma.client.update } }) =>
        tx.client.update({ where: { id }, data: { email: "right@example.com" } });
      const refused = await meanwhile(correct, () => put(id, { name: "Ann", email: "mine@example.com" }));
      expect(refused.status).toBe(409);
      expect(JSON.stringify(await refused.json())).toMatch(/Reload the page/);
      expect((await prisma.client.findUniqueOrThrow({ where: { id } })).email).toBe("right@example.com");
    });
  });

  describe("Zoho", () => {
    const zoho = async () => {
      const made = await prisma.integration.create({
        data: {
          userId: ids.user,
          provider: "ZOHO",
          name: "Zoho CRM",
          icon: "/integrations/zoho-logo.svg",
          status: "CONNECTED",
          tenantId: "https://www.zohoapis.com.au",
          companyId: "AU",
        },
      });
      ids.integration = made.id;
      return new ZohoClient(made.id);
    };

    it("does not offer back the deals RestoreAssist sent there", async () => {
      const client = await zoho();
      const inspection = await prisma.inspection.create({
        data: { userId: ids.user, inspectionNumber: `${S}-1`, propertyAddress: "1 St", propertyPostcode: "4000" },
      });
      await prisma.externalJob.create({
        data: {
          integrationId: ids.integration,
          externalId: `ra-job:${inspection.id}`,
          title: "Sent",
          rawData: { zohoId: "555" },
        },
      });
      vi.spyOn(client, "fetchJobs").mockResolvedValue([job("deal:555"), job("deal:556")]);
      await client.syncJobs();
      const refused = await send("jobs", "deal:555", {}, "zoho");
      expect(refused).toMatchObject({ imported: 0, failed: 1 });
      expect(refused.errors[0].error).toMatch(/here already/);
      expect(await send("jobs", "deal:556", {}, "zoho")).toMatchObject({ imported: 1 });
      await prisma.inspection.delete({ where: { id: inspection.id } });
    });

    it("knows a deal it sent before Zoho's number for it is back", async () => {
      const client = await zoho();
      const inspection = await prisma.inspection.create({
        data: { userId: ids.user, inspectionNumber: `${S}-2`, propertyAddress: "1 St", propertyPostcode: "4000" },
      });
      const sent = (id: string) => ({ ...job("deal:7"), description: `Burst pipe\nRestoreAssist job ${id}` });
      const read = vi.spyOn(client, "fetchJobs").mockResolvedValue([sent(inspection.id)]);
      await client.syncJobs();
      expect(await send("jobs", "deal:7", {}, "zoho")).toMatchObject({ imported: 0, failed: 1 });
      // The words alone do not make it one.
      read.mockResolvedValue([sent("nobody")]);
      await client.syncJobs();
      await prisma.$transaction((tx) =>
        rememberSentDeal(tx, ids.integration, { id: inspection.id, address: "1 St", status: "DRAFT" }, "7", new Date()),
      );
      expect(await send("jobs", "deal:7", {}, "zoho")).toMatchObject({ imported: 0, failed: 1 });
      await prisma.inspection.delete({ where: { id: inspection.id } });
    });

    it.each(["", ", also once it was connected again"])("imports a copy somebody made in Zoho of a deal that was sent there%s", async (again) => {
      const client = await zoho();
      const inspection = await prisma.inspection.create({
        data: { userId: ids.user, inspectionNumber: `${S}-3`, propertyAddress: "1 St", propertyPostcode: "4000" },
      });
      await prisma.$transaction((tx) =>
        rememberSentDeal(tx, ids.integration, { id: inspection.id, address: "1 St", status: "DRAFT" }, "1", new Date()),
      );
      if (again) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        await prisma.integration.update({ where: { id: ids.integration }, data: { config: newConnection() } });
      }
      const deal = (n: number) => ({ ...job(`deal:${n}`), description: `RestoreAssist job ${inspection.id}` });
      vi.spyOn(client, "fetchJobs").mockResolvedValue([deal(1), deal(2)]);
      await client.syncJobs();
      expect(await send("jobs", "deal:1", {}, "zoho")).toMatchObject({ imported: 0, failed: 1 });
      expect(await send("jobs", "deal:2", {}, "zoho")).toMatchObject({ imported: 1 });
      await prisma.inspection.delete({ where: { id: inspection.id } });
    });

    it("lets go of a company that was taken for somebody who works there", async () => {
      const client = await zoho();
      const ann = await prisma.client.create({ data: { userId: ids.user, name: "Ann", email: "ann@example.com" } });
      await prisma.externalClient.create({
        data: { integrationId: ids.integration, externalId: `ra-account:${ann.id}`, name: "Acme", rawData: { zohoId: "9" } },
      });
      const acme = person("account:9", "Acme", { email: undefined });
      vi.spyOn(client, "fetchClients").mockResolvedValue([acme]);
      await client.syncClients();
      await prisma.externalClient.updateMany({
        where: { integrationId: ids.integration, externalId: "account:9" },
        data: { contactId: ann.id },
      });
      await client.syncClients();
      expect((await rowOf("clients", "account:9")).contactId).toBeNull();
    });

    it("does not put back a detail somebody took off, but takes a new one", async () => {
      const client = await zoho();
      const ann = (phone: string) => person("contact:1", "Ann", { email: "ann@example.com", phone });
      const read = vi.spyOn(client, "fetchClients").mockResolvedValue([ann("0400")]);
      await client.syncClients();
      const { contactId } = await rowOf("clients", "contact:1");
      const phone = async () => (await prisma.client.findUniqueOrThrow({ where: { id: contactId! } })).phone;
      expect(await phone()).toBe("0400");
      await prisma.client.update({ where: { id: contactId! }, data: { phone: null } });
      await client.syncClients();
      expect(await phone()).toBeNull();
      read.mockResolvedValue([ann("0499")]);
      await client.syncClients();
      expect(await phone()).toBe("0499");
    });

    it("does not take a company for the one person here who works there", async () => {
      const client = await zoho();
      const make = (name: string) =>
        prisma.client.create({ data: { userId: ids.user, name, email: `${name}@example.com` } });
      const [ann, acme] = [await make("Ann"), await make("Acme")];
      const sentAs = (kind: string, id: string, zohoId: string) =>
        prisma.externalClient.create({
          data: { integrationId: ids.integration, externalId: `${kind}:${id}`, name: "Sent", rawData: { zohoId } },
        });
      await sentAs("ra-account", ann.id, "9");
      await sentAs("ra-account", acme.id, "8");
      await sentAs("ra-customer", ann.id, "1");
      const noEmail = { email: undefined };
      vi.spyOn(client, "fetchClients").mockResolvedValue([
        person("account:9", "Anns Employer", noEmail),
        person("account:8", "Acme", noEmail),
        person("contact:1", "Annie", noEmail),
      ]);
      await client.syncClients();
      expect((await rowOf("clients", "account:9")).contactId).not.toBe(ann.id);
      expect((await rowOf("clients", "account:8")).contactId).toBe(acme.id);
      expect((await rowOf("clients", "contact:1")).contactId).toBe(ann.id);
    });

    it("keeps the business a customer belongs to, and a deal's customer in the history", async () => {
      const client = await zoho();
      await prisma.client.create({ data: { userId: ids.user, name: "Other", email: "shared@example.com" } });
      vi.spyOn(client, "fetchClients").mockResolvedValue([
        person("contact:1", "Ann", { email: "shared@example.com", rawData: { Account_Name: { name: "Acme", id: "9" } } }),
      ]);
      await client.syncClients();
      await prisma.client.deleteMany({ where: { userId: ids.user } });
      expect(await send("clients", "contact:1", {}, "zoho")).toMatchObject({ imported: 1 });
      expect(await prisma.client.findFirstOrThrow({ where: { userId: ids.user } })).toMatchObject({ company: "Acme" });
      vi.spyOn(client, "fetchJobs").mockResolvedValue([{ ...job("deal:1"), customerName: "Acme" } as ExternalJobData]);
      await client.syncJobs();
      expect(await prisma.historicalJob.findFirstOrThrow({ where: { tenantId: ids.user } })).toMatchObject({ customerName: "Acme" });
    });
  });
});
