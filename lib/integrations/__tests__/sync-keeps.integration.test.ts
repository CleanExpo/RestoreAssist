/**
 * What a sync may and may not change here, against a real database.
 *
 * Runs only when DATABASE_URL is set.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const ids = vi.hoisted(() => ({ user: "", integration: "" }));
vi.mock("next-auth", () => ({
  getServerSession: async () => ({ user: { id: ids.user, role: "ADMIN" } }),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/integrations/zoho/queue", () => ({ scheduleZohoCustomerPush: vi.fn() }));

import { prisma } from "@/lib/prisma";
import * as clientsRoute from "@/app/api/integrations/oauth/[provider]/clients/route";
import * as jobsRoute from "@/app/api/integrations/oauth/[provider]/jobs/route";
import { POST as createClient } from "@/app/api/clients/route";
import { PUT as saveReport } from "@/app/api/reports/[id]/route";
import { ServiceM8Client } from "@/lib/integrations/servicem8/client";
import { ZohoClient } from "@/lib/integrations/zoho/client";
import type { ExternalClientData, ExternalJobData } from "@/lib/integrations/base-client";

const S = `keeps-${Date.now().toString(36)}`;
const context = { params: Promise.resolve({ provider: "servicem8" }) };
const URL_BASE = "http://localhost/api/integrations/oauth/servicem8";

const send = async (kind: "clients" | "jobs", list: string[], extra: object = {}) => {
  const route = kind === "clients" ? clientsRoute : jobsRoute;
  const where = { integrationId: ids.integration, externalId: { in: list.filter((id) => !id.includes("\0")) } };
  const shown =
    kind === "clients"
      ? await prisma.externalClient.findMany({ where })
      : await prisma.externalJob.findMany({ where });
  const rows = Object.fromEntries(shown.map((row) => [row.externalId, row.id]));
  const res = await route.POST(
    new NextRequest(`${URL_BASE}/${kind}`, {
      method: "POST",
      body: JSON.stringify(
        kind === "clients"
          ? { clientIds: list, rows, ...extra }
          : { jobIds: list, rows, jobType: "WATER", ...extra },
      ),
    }),
    context,
  );
  return { status: res.status, ...(await res.json()) };
};
const unimported = async (kind: "clients" | "jobs", query = "") => {
  const route = kind === "clients" ? clientsRoute : jobsRoute;
  const res = await route.GET(new NextRequest(`${URL_BASE}/${kind}?unimported=1${query}`), context);
  return res.json();
};

/** ServiceM8 as it answers now. */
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
const reportOf = async (externalId: string) => {
  const { claimId } = await prisma.externalJob.findFirstOrThrow({
    where: { externalId, integration: { userId: ids.user } },
  });
  return prisma.report.findUniqueOrThrow({
    where: { id: claimId! },
    select: { id: true, clientName: true, clientId: true },
  });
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

describe.skipIf(!process.env.DATABASE_URL)("what a sync keeps", () => {
  beforeAll(async () => {
    const user = await prisma.user.create({
      data: {
        email: `${S}@test.local`,
        role: "ADMIN",
        subscriptionStatus: "ACTIVE",
        monthlyResetDate: new Date(Date.now() + 86_400_000),
      },
    });
    ids.user = user.id;
  });
  beforeEach(async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const made = await prisma.integration.create({
      data: { userId: ids.user, provider: "SERVICEM8", name: "ServiceM8", status: "CONNECTED" },
    });
    ids.integration = made.id;
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    await prisma.report.deleteMany({ where: { userId: ids.user } });
    await prisma.historicalJob.deleteMany({ where: { tenantId: ids.user } });
    await prisma.integration.deleteMany({ where: { userId: ids.user } });
    await prisma.client.deleteMany({ where: { userId: ids.user } });
  });
  afterAll(async () => {
    if (ids.user) await prisma.user.delete({ where: { id: ids.user } });
  });

  it("leaves a finished report as it was, and corrects an open one", async () => {
    await sync({ clients: [person("ann")], jobs: [job("done", "ann"), job("open", "ann")] });
    await send("jobs", ["done", "open"]);
    await prisma.report.update({
      where: { id: (await reportOf("done")).id },
      data: { status: "COMPLETED" },
    });
    await sync({ clients: [person("ann", "Annabel")] });
    await send("clients", ["ann"]);
    expect(await reportOf("done")).toMatchObject({ clientName: "ann", clientId: null });
    const open = await reportOf("open");
    expect(open.clientName).toBe("Annabel");
    expect(open.clientId).toBeTruthy();
  });

  it("names and links a job whose customer was not synced yet", async () => {
    await sync({ jobs: [job("unknown", "later")] });
    await send("jobs", ["unknown"]);
    expect((await reportOf("unknown")).clientName).toBe("To be completed");
    await sync({ clients: [person("later", "Came Later")] });
    expect((await reportOf("unknown")).clientName).toBe("Came Later");
    await send("clients", ["later"]);
    const report = await reportOf("unknown");
    expect(report.clientName).toBe("Came Later");
    expect(report.clientId).toBeTruthy();
  });

  it("leaves a report with its customer when the job is given to someone else there", async () => {
    await sync({ clients: [person("ann"), person("bob")], jobs: [job("in", "ann"), job("named", "ann")] });
    await send("jobs", ["named"]);
    await send("clients", ["bob"]);
    await prisma.externalClient.updateMany({
      where: { integrationId: ids.integration, externalId: "ann" },
      data: { email: null },
    });
    await send("clients", ["ann"]);
    await send("jobs", ["in"]);
    const before = await reportOf("in");
    expect(before).toMatchObject({ clientName: "ann", clientId: expect.any(String) });
    await sync({ jobs: [job("in", "bob"), job("named", "bob")] });
    expect(await reportOf("in")).toEqual(before);
    expect((await reportOf("named")).clientName).toBe("ann");
    // The job itself says who has it now.
    expect(
      await prisma.externalJob.findFirst({ where: { externalId: "in", integrationId: ids.integration } }),
    ).toMatchObject({ clientExternalId: "bob" });
  });

  it("does not put back what a later sync corrected while a slow one was reading", async () => {
    const slow = new ServiceM8Client(ids.integration);
    vi.spyOn(slow, "fetchClients").mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      await sync({ clients: [person("ann", "New Name")] });
      return [person("ann", "Old Name")];
    });
    vi.spyOn(slow, "fetchJobs").mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      await sync({ jobs: [{ ...job("j"), title: "New title" }] });
      return [{ ...job("j"), title: "Old title" }];
    });
    await slow.syncClients();
    await slow.syncJobs();
    const where = { integrationId: ids.integration };
    expect((await prisma.externalClient.findFirstOrThrow({ where })).name).toBe("New Name");
    expect((await prisma.externalJob.findFirstOrThrow({ where })).title).toBe("New title");
  });

  it("keeps the rest when one record cannot be saved, and says so once they are in", async () => {
    const logged = async () =>
      (await prisma.integrationSyncLog.findMany({
        where: { integrationId: ids.integration },
        orderBy: { startedAt: "asc" },
      })).map((log) => [log.syncType, log.status, log.recordsProcessed, log.recordsFailed]);
    const client = await sync({ clients: [person("one"), person("bad", "a\0b"), person("two")] });
    expect(client.notSaved).toBe(1);
    // The other is noted as not read, and offered to nobody.
    expect((await unimported("clients")).clients.map((row: { externalId: string }) => row.externalId).sort()).toEqual(["one", "two"]);
    expect(await logged()).toEqual([["CLIENTS", "PARTIAL", 2, 1]]);
    // Nothing could be saved: that is not a success with none.
    await expect(sync({ jobs: [{ ...job("bad"), title: "a\0b" }] })).rejects.toThrow();
    expect((await logged()).at(-1)).toEqual(["JOBS", "FAILED", 0, 1]);
  });

  it("stops offering what the other system no longer lists, until it is back", async () => {
    await sync({ clients: [person("ann"), person("bob")], jobs: [job("a"), job("b")] });
    await sync({ clients: [person("ann")], jobs: [job("a")] });
    const offered = async () => [
      (await unimported("clients")).clients.map((row: { externalId: string }) => row.externalId),
      (await unimported("jobs")).jobs.map((row: { externalId: string }) => row.externalId),
    ];
    expect(await offered()).toEqual([["ann"], ["a"]]);
    for (const [kind, id] of [["clients", "bob"], ["jobs", "b"]] as const) {
      const refused = await send(kind, [id]);
      expect(refused).toMatchObject({ status: 422, imported: 0, failed: 1 });
      expect(refused.errors[0].error).toContain("No longer in ServiceM8");
    }
    await sync({ clients: [person("ann"), person("bob")], jobs: [job("a"), job("b")] });
    expect((await offered()).map((list) => list.length)).toEqual([2, 2]);
    // A list that could not be read to its end takes nothing away.
    const cut = new ServiceM8Client(ids.integration);
    vi.spyOn(cut, "fetchClients").mockRejectedValue(new Error("cut off"));
    await expect(cut.syncClients()).rejects.toThrow("cut off");
    expect((await unimported("clients")).pagination.total).toBe(2);
  });

  it("offers only what came in, by search and status, without the other system's own answer", async () => {
    await prisma.externalClient.createMany({
      data: ["ra-account:1", "ra-customer:1", "real"].map((externalId) => ({
        integrationId: ids.integration,
        externalId,
        name: `Mock ${externalId}`,
        rawData: { Balance: 1234 },
      })),
    });
    await prisma.externalJob.createMany({
      data: [
        { externalId: "ra-job:1", title: "Sent out", status: "PAID" },
        { externalId: "paid", title: "Burst 100% pipe", status: "PAID" },
        { externalId: "draft", title: "Burst 100 pipe", status: "DRAFT" },
      ].map((row) => ({ ...row, integrationId: ids.integration, rawData: { Total: 1234 } })),
    });
    const listed = async (kind: "clients" | "jobs", query = "") =>
      (await unimported(kind, query))[kind].map((row: { externalId: string }) => row.externalId).sort();
    expect(await listed("clients")).toEqual(["real"]);
    expect(await listed("jobs")).toEqual(["draft", "paid"]);
    expect(await listed("jobs", "&status=PAID")).toEqual(["paid"]);
    expect(await listed("jobs", `&search=${encodeURIComponent("100%")}`)).toEqual(["paid"]);
    expect(await listed("clients", "&search=nobody")).toEqual([]);
    expect(await send("clients", ["ra-customer:1"])).toMatchObject({ imported: 0, failed: 1 });
    expect(await send("jobs", ["ra-job:1"])).toMatchObject({ imported: 0, failed: 1 });
    for (const [kind, route] of [["clients", clientsRoute], ["jobs", jobsRoute]] as const) {
      const plain = await (await route.GET(new NextRequest(`${URL_BASE}/${kind}`), context)).text();
      const waiting = JSON.stringify(await unimported(kind));
      for (const text of [plain, waiting]) {
        expect(text).toContain("externalId");
        expect(text).not.toMatch(/rawData|1234|ra-/);
      }
    }
  });

  it("still reaches a record renamed between two pages", async () => {
    await sync({ clients: ["a", "b", "c"].map((id) => person(id)) });
    const first = await unimported("clients", "&limit=2");
    const seen = first.clients.map((row: { name: string }) => row.name);
    const unseen = ["a", "b", "c"].find((name) => !seen.includes(name))!;
    await sync({ clients: ["a", "b", "c"].map((id) => person(id, id === unseen ? "0 first" : id)) });
    const second = await unimported("clients", `&limit=2&after=${first.pagination.next}`);
    expect(second.clients.map((row: { name: string }) => row.name)).toEqual(["0 first"]);
  });

  it("answers 400 to an id the database cannot hold, and counts one sent twice once", async () => {
    await sync({ clients: [person("ann")], jobs: [job("a")] });
    for (const [kind, id] of [["clients", "ann"], ["jobs", "a"]] as const) {
      expect((await send(kind, ["a\0b"])).status).toBe(400);
      expect(await send(kind, [id, id, "none", "none"])).toMatchObject({ imported: 1, failed: 1 });
    }
  });

  it("counts an imported job against the month's reports, and stops at the last", async () => {
    await sync({ jobs: [job("a"), job("b"), job("c")] });
    const use = (monthlyReportsUsed: number) =>
      prisma.user.update({ where: { id: ids.user }, data: { monthlyReportsUsed } });
    await use(48);
    const result = await send("jobs", ["a", "b", "c"]);
    expect(result).toMatchObject({ status: 200, imported: 2, failed: 1 });
    expect(result.errors[0].error).toMatch(/limit reached/i);
    // One that is in already is not counted again.
    expect(await send("jobs", ["a"])).toMatchObject({ imported: 1 });
    const { monthlyReportsUsed } = await prisma.user.findUniqueOrThrow({ where: { id: ids.user } });
    expect(monthlyReportsUsed).toBe(50);
    expect(await prisma.report.count({ where: { userId: ids.user } })).toBe(2);
    await use(0);
  });

  it("does not put back what was cleared on a customer imported before", async () => {
    await sync({ clients: [person("ann", "ann", { phone: "0400 000 000" })] });
    await send("clients", ["ann"]);
    const { id } = await prisma.client.findFirstOrThrow({ where: { userId: ids.user } });
    await prisma.client.update({ where: { id }, data: { phone: null } });
    expect(await send("clients", ["ann"])).toMatchObject({ imported: 1 });
    expect((await prisma.client.findUniqueOrThrow({ where: { id } })).phone).toBeNull();
  });

  it("does not replace a phone number that was corrected here", async () => {
    await sync({ clients: [person("ann", "ann", { phone: "0400 000 000" })] });
    await send("clients", ["ann"]);
    const { id } = await prisma.client.findFirstOrThrow({ where: { userId: ids.user } });
    await prisma.client.update({ where: { id }, data: { phone: "0411 111 111" } });
    await sync({ clients: [person("ann", "ann", { phone: "0422 222 222" })] });
    await send("clients", ["ann"]);
    expect((await prisma.client.findUniqueOrThrow({ where: { id } })).phone).toBe("0411 111 111");
  });

  describe("two customers with one mailbox", () => {
    const shared = (externalId: string, name: string) =>
      person(externalId, name, { email: "shared@example.com" });

    it("asks when the client was renamed here, by the name it has now", async () => {
      await sync({ clients: [shared("1", "Ann")] });
      await send("clients", ["1"]);
      await prisma.client.updateMany({ where: { userId: ids.user }, data: { name: "Zoe" } });
      await sync({ clients: [shared("1", "Ann"), shared("2", "Ann")] });
      const asked = await send("clients", ["2"]);
      expect(asked).toMatchObject({ imported: 0, failed: 1 });
      expect(asked.errors[0].match.name).toBe("Zoe");
    });

    it.each([
      ["", "Ann"],
      ["Unnamed contact", "Unnamed contact"],
      ["Ann", ""],
      ["shared@example.com", "shared@example.com"],
    ])("asks when there is no real name to go by (%j, %j)", async (here, incoming) => {
      await prisma.client.create({
        data: { userId: ids.user, name: here, email: "shared@example.com" },
      });
      await sync({ clients: [shared("1", incoming)] });
      const asked = await send("clients", ["1"]);
      expect(asked).toMatchObject({ imported: 0, failed: 1 });
      expect(asked.errors[0].match.clientId).toBeTruthy();
      expect(asked.errors[0].match.name.trim()).not.toBe("");
    });

    it("compares every customer already linked, however many", async () => {
      const client = await prisma.client.create({
        data: { userId: ids.user, name: "Ann", email: "shared@example.com" },
      });
      await prisma.externalClient.createMany({
        data: Array.from({ length: 61 }, (_, i) => ({
          integrationId: ids.integration,
          externalId: `linked-${i}`,
          name: i === 60 ? "Somebody Else" : "Ann",
          contactId: client.id,
          rawData: {},
        })),
      });
      await prisma.externalClient.create({
        data: { integrationId: ids.integration, externalId: "new", name: "Ann", email: "shared@example.com", rawData: {} },
      });
      const asked = await send("clients", ["new"]);
      expect(asked.errors[0].match.name).toContain("Somebody Else");
    });

    it("takes a yes only for the two people it was asked about", async () => {
      await prisma.client.create({
        data: { userId: ids.user, name: "Ann", email: "shared@example.com" },
      });
      await sync({ clients: [shared("1", "Bob")] });
      const { proof } = (await send("clients", ["1"])).errors[0].match;
      // The other system gives that id to somebody else before the answer.
      await sync({ clients: [shared("1", "Mallory")] });
      const again = await send("clients", ["1"], { sameAs: { "1": proof } });
      expect(again).toMatchObject({ imported: 0, failed: 1 });
      expect(again.errors[0].error).toContain("Mallory");
      expect(
        await send("clients", ["1"], { sameAs: { "1": again.errors[0].match.proof } }),
      ).toMatchObject({ imported: 1 });
    });

    it("makes one client when it is typed in and imported at once, whatever the capitals", async () => {
      for (let i = 0; i < 5; i++) {
        const email = `race${i}@example.com`;
        await sync({ clients: [person(`r${i}`, "Ann", { email })] });
        const type = () =>
          createClient(
            new NextRequest("http://localhost/api/clients", {
              method: "POST",
              body: JSON.stringify({ name: "Ann", email: ` ${email.toUpperCase()}` }),
            }),
          );
        await Promise.all([type(), send("clients", [`r${i}`]), type()]);
        expect(
          await prisma.client.count({
            where: { userId: ids.user, email: { contains: `race${i}@`, mode: "insensitive" } },
          }),
        ).toBe(1);
      }
    });
  });

  it("refuses an edit from a page opened before the report got its client", async () => {
    await sync({ clients: [person("ann")], jobs: [job("a", "ann")] });
    await send("jobs", ["a"]);
    const opened = await reportOf("a");
    const save = (body: object) =>
      saveReport(
        new NextRequest(`http://localhost/api/reports/${opened.id}`, {
          method: "PUT",
          body: JSON.stringify(body),
        }),
        { params: Promise.resolve({ id: opened.id }) },
      );
    await prisma.client.create({
      data: { userId: ids.user, name: "Kept Name", email: "ann@example.com" },
    });
    const { proof } = (await send("clients", ["ann"])).errors[0].match;
    await send("clients", ["ann"], { sameAs: { ann: proof } });
    const linked = await reportOf("a");
    expect(linked.clientName).toBe("Kept Name");
    const shown = (report: typeof opened) => ({
      clientId: report.clientId,
      clientName: report.clientName,
    });
    // This page's own name, and one from before pages said what they showed.
    expect((await save({ clientName: "ann", customerShown: shown(opened) })).status).toBe(409);
    expect((await save({ clientName: "ann" })).status).toBe(409);
    expect(await reportOf("a")).toEqual(linked);
    expect(
      (await save({ clientName: "Kept Name", title: "T", customerShown: shown(linked) })).status,
    ).toBe(200);
    // Nothing about the customer in it, so nothing to refuse.
    expect((await save({ title: "Other" })).status).toBe(200);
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
      return new ZohoClient(made.id);
    };

    it("keeps the link, and still fills in blanks, when the email is taken off", async () => {
      const client = await zoho();
      const list = vi.spyOn(client, "fetchClients");
      list.mockResolvedValue([person("contact:1", "Ann", { email: "ann@example.com" })]);
      await client.syncClients();
      const link = () =>
        prisma.externalClient.findFirstOrThrow({ where: { externalId: "contact:1", integration: { userId: ids.user } } });
      const { contactId } = await link();
      expect(contactId).toBeTruthy();
      list.mockResolvedValue([person("contact:1", "Ann", { email: undefined, phone: "0400 000 000" })]);
      await client.syncClients();
      expect(await link()).toMatchObject({ contactId, email: null });
      expect(await prisma.client.findUniqueOrThrow({ where: { id: contactId! } })).toMatchObject({
        phone: "0400 000 000",
      });
    });

    it("keeps a lead whole or not at all", async () => {
      const client = await zoho();
      const lead = (over: object) => ({
        externalId: "lead:1",
        title: "Burst pipe",
        clientExternalId: "lead:1",
        rawData: { Full_Name: "Jo", Email: "jo@example.com", ...over },
      });
      const list = vi.spyOn(client, "fetchJobs");
      list.mockResolvedValue([lead({ City: "Refused" }), { ...job("deal:1"), rawData: {} }]);
      // The history is written last. The database refuses it, for this one only.
      const rule = `"${S.replace(/\W/g, "_")}_refused"`;
      await prisma.$executeRawUnsafe(
        `ALTER TABLE "HistoricalJob" ADD CONSTRAINT ${rule} CHECK ("suburb" <> 'Refused') NOT VALID`,
      );
      try {
        await client.syncJobs();
      } finally {
        await prisma.$executeRawUnsafe(`ALTER TABLE "HistoricalJob" DROP CONSTRAINT ${rule}`);
      }
      const count = async () => [
        await prisma.externalJob.count({ where: { externalId: "lead:1", integration: { userId: ids.user } } }),
        await prisma.externalClient.count({ where: { externalId: "lead:1", integration: { userId: ids.user } } }),
        await prisma.client.count({ where: { userId: ids.user } }),
        await prisma.historicalJob.count({ where: { tenantId: ids.user, externalId: { endsWith: "lead:1" } } }),
      ];
      expect(await count()).toEqual([0, 0, 0, 0]);
      list.mockResolvedValue([lead({ City: "Perth" })]);
      await client.syncJobs();
      expect(await count()).toEqual([1, 1, 1, 1]);
    });

    it("does not put back from another record what was cleared here", async () => {
      const client = await zoho();
      const list = vi.spyOn(client, "fetchClients");
      const ann = person("contact:1", "Ann", { email: "ann@example.com", phone: "0400 000 000" });
      list.mockResolvedValue([ann]);
      await client.syncClients();
      const { id } = await prisma.client.findFirstOrThrow({ where: { userId: ids.user } });
      await prisma.client.update({ where: { id }, data: { phone: "" } });
      // The same person is in Zoho twice, the second with something new.
      list.mockResolvedValue([ann, { ...ann, externalId: "contact:2", address: "1 New St" }]);
      await client.syncClients();
      expect(await prisma.client.findUniqueOrThrow({ where: { id } })).toMatchObject({ phone: "", address: "1 New St" });
    });

    it("clears what Zoho cleared from the history too", async () => {
      const client = await zoho();
      const list = vi.spyOn(client, "fetchJobs");
      const lead = { externalId: "lead:2", title: "T", rawData: { Company: "Acme" }, address: "1 St" };
      list.mockResolvedValue([lead]);
      await client.syncJobs();
      const read = () => prisma.historicalJob.findFirstOrThrow({ where: { tenantId: ids.user } });
      expect(await read()).toMatchObject({ address: "1 St", customerName: "Acme" });
      list.mockResolvedValue([{ ...lead, address: undefined as never, rawData: {} as never }]);
      await client.syncJobs();
      expect(await read()).toMatchObject({ address: null, customerName: null });
    });

    it("keeps the mobile of a lead who gave no other number", async () => {
      const client = await zoho();
      vi.spyOn(client, "fetchJobs").mockResolvedValue([
        { externalId: "lead:4", title: "T", rawData: { Full_Name: "Lee", Mobile: "0400 000 000" } },
      ]);
      await client.syncJobs();
      expect(
        await prisma.externalClient.findFirstOrThrow({ where: { externalId: "lead:4", integration: { userId: ids.user } } }),
      ).toMatchObject({ phone: "0400 000 000" });
    });

    it("takes a lost customer off the list without touching the leads", async () => {
      const client = await zoho();
      vi.spyOn(client, "fetchJobs").mockResolvedValue([
        { externalId: "lead:3", title: "T", rawData: { Full_Name: "Lee" } },
      ]);
      const list = vi.spyOn(client, "fetchClients");
      // With no email there is nobody here to link the first to.
      list.mockResolvedValue([person("contact:1", "Con", { email: undefined }), person("account:1")]);
      await client.syncJobs();
      await client.syncClients();
      list.mockResolvedValue([person("account:1")]);
      await client.syncClients();
      const res = await clientsRoute.GET(
        new NextRequest("http://localhost/api/integrations/oauth/zoho/clients?unimported=1"),
        { params: Promise.resolve({ provider: "zoho" }) },
      );
      const names = (await res.json()).clients.map((row: { externalId: string }) => row.externalId);
      expect(names).toEqual(["lead:3"]);
    });
  });
});
