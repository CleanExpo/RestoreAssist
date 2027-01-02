/** Which Zoho record a change goes to. Runs only when DATABASE_URL is set. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const upsertRecord = vi.hoisted(() => vi.fn(async (_module: string, _body: unknown): Promise<string> => "made-there"));
vi.mock("../client", () => ({
  ZohoClient: class {
    upsertRecord = upsertRecord;
    forConnection() {
      return this;
    }
  },
}));

import { prisma } from "@/lib/prisma";
import { newConnection, readConnection } from "../../connection";
import { enqueueZohoCustomer, enqueueZohoJob, processZohoSyncBatch } from "../queue";

const S = `zoho-queue-${Date.now().toString(36)}`;

describe.skipIf(!process.env.DATABASE_URL)("sending to Zoho", () => {
  let userId = "";
  let zohoId = "";
  beforeAll(async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const user = await prisma.user.create({
      data: { email: `${S}@test.local`, role: "ADMIN", subscriptionStatus: "ACTIVE" },
    });
    userId = user.id;
    const zoho = await prisma.integration.create({
      data: {
        userId,
        provider: "ZOHO",
        name: "Zoho CRM",
        icon: "/integrations/zoho-logo.svg",
        status: "CONNECTED",
        tenantId: "https://www.zohoapis.com.au",
        companyId: "AU",
        accessToken: "synthetic",
        refreshToken: "synthetic",
      },
    });
    zohoId = zoho.id;
  });
  afterAll(async () => {
    await prisma.zohoSyncJob.deleteMany({ where: { userId } });
    await prisma.integration.deleteMany({ where: { userId } });
    await prisma.user.delete({ where: { id: userId } });
  });

  it("uses Zoho's number for a deal only in the connection it is from", async () => {
    const job = { id: `${S}-job`, number: "1", address: "1 St", status: "DRAFT" };
    const key = { integrationId_externalId: { integrationId: zohoId, externalId: `ra-job:${job.id}` } };
    await prisma.externalJob.create({
      data: { integrationId: zohoId, externalId: `ra-job:${job.id}`, title: "Sent", rawData: { zohoId: "555" } },
    });
    const sent = async () => {
      upsertRecord.mockClear();
      await enqueueZohoJob(userId, job);
      await processZohoSyncBatch();
      await vi.waitFor(() => expect(upsertRecord).toHaveBeenCalled());
      await vi.waitFor(async () =>
        expect((await prisma.zohoSyncJob.findFirstOrThrow({ where: { userId } })).status).not.toMatch(/PENDING|PROCESSING/),
      );
      return JSON.stringify(upsertRecord.mock.calls[0][1]);
    };
    expect(await sent()).toContain('"555"');

    await prisma.externalJob.update({ where: key, data: { rawData: { zohoId: "555" } } });
    await prisma.integration.update({
      where: { id: zohoId },
      data: { config: newConnection() },
    });
    expect(await sent()).not.toContain('"555"');
    // The number it has there now is used from then on.
    expect((await prisma.externalJob.findUniqueOrThrow({ where: key })).rawData).toEqual({ zohoId: "made-there" });
    expect(await sent()).toContain('"made-there"');
  });

  describe("while it is being sent", () => {
    const customer = (name: string, more: object = {}) => ({ id: `${S}-c`, name, email: "ann@example.com", ...more });
    const line = () => prisma.zohoSyncJob.findFirstOrThrow({ where: { userId, entityType: "CUSTOMER" } });
    const settled = () =>
      vi.waitFor(async () => expect((await line()).status).not.toMatch(/PENDING|PROCESSING/), 5000);
    const sentTo = (module: string) =>
      upsertRecord.mock.calls.filter(([to]) => to === module).map(([, body]) => JSON.stringify(body));
    beforeEach(async () => {
      await prisma.zohoSyncJob.deleteMany({ where: { userId } });
      await prisma.integration.update({
        where: { id: zohoId },
        data: { config: newConnection(), status: "CONNECTED" },
      });
      upsertRecord.mockReset().mockResolvedValue("made-there");
    });

    it("sends a change made meanwhile after the one on its way", async () => {
      upsertRecord.mockImplementationOnce(async () => {
        await enqueueZohoCustomer(userId, customer("Ann Second"));
        return "made-there";
      });
      await enqueueZohoCustomer(userId, customer("Ann First"));
      await vi.waitFor(() => expect(sentTo("Contacts")).toHaveLength(2), 5000);
      await settled();
      expect(sentTo("Contacts")[0]).toContain("First");
      expect(sentTo("Contacts")[1]).toContain("Second");
      expect((await line()).status).toBe("COMPLETED");
    });

    it("sends nothing to another Zoho that was connected meanwhile", async () => {
      const connectAgain = () =>
        prisma.integration.update({ where: { id: zohoId }, data: { config: newConnection() } });
      upsertRecord.mockImplementationOnce(async () => {
        await connectAgain();
        return "from-the-old-one";
      });
      await enqueueZohoCustomer(userId, customer("Ann", { company: "Acme" }));
      await settled();
      expect(await line()).toMatchObject({ status: "SKIPPED", errorMessage: expect.stringMatching(/connected again/) });
      expect(sentTo("Contacts")).toEqual([]);
      expect(
        await prisma.externalClient.count({
          where: { integrationId: zohoId, rawData: { path: ["zohoId"], equals: "from-the-old-one" } },
        }),
      ).toBe(0);
      expect((await prisma.integration.findUniqueOrThrow({ where: { id: zohoId } })).status).toBe("CONNECTED");

      // Nor one that still waited in line when it was connected.
      await prisma.zohoSyncJob.updateMany({ where: { userId }, data: { status: "PENDING" } });
      upsertRecord.mockClear();
      await processZohoSyncBatch();
      expect(upsertRecord).not.toHaveBeenCalled();
      expect((await line()).status).toBe("SKIPPED");
    });

    const notices = async () =>
      (await prisma.integrationSyncLog.findMany({ where: { integrationId: zohoId }, select: { errorMessage: true } }))
        .map(({ errorMessage }) => errorMessage);
    const reconnect = async () => {
      const config = newConnection();
      await prisma.integration.update({ where: { id: zohoId }, data: { config } });
      return readConnection(config).id;
    };
    /** A line as it was left, with nobody starting to send it. */
    const left = (payload: object, more: object = {}) =>
      prisma.zohoSyncJob.create({
        data: { userId, entityType: "CUSTOMER", entityId: `${S}-c`, payload: { ...customer("Ann"), ...payload }, ...more },
      });
    const connected = async () =>
      readConnection((await prisma.integration.findUniqueOrThrow({ where: { id: zohoId } })).config).id;

    it("says so when what was waiting is not sent", async () => {
      await left({ connection: await connected() });
      await reconnect();
      await processZohoSyncBatch();
      expect((await line()).status).toBe("SKIPPED");
      expect(await notices()).toContainEqual(expect.stringMatching(/^Ann: Zoho was connected again/));
    });

    it("sends nothing that says no connection to one made since", async () => {
      await left({});
      await processZohoSyncBatch();
      expect(upsertRecord).not.toHaveBeenCalled();
      expect((await line()).status).toBe("SKIPPED");
    });

    it("does not say that what was sent was not", async () => {
      upsertRecord.mockImplementationOnce(async () => {
        await reconnect();
        return "sent";
      });
      await enqueueZohoCustomer(userId, customer("Ann"));
      await settled();
      expect(await line()).toMatchObject({ status: "COMPLETED", errorMessage: expect.stringMatching(/^This was sent/) });

      upsertRecord.mockImplementationOnce(async () => {
        await reconnect();
        return "acme";
      });
      await enqueueZohoCustomer(userId, customer("Ann", { company: "Acme" }));
      await settled();
      expect(await line()).toMatchObject({ status: "SKIPPED", errorMessage: expect.stringMatching(/only the company/) });
    });

    it("keeps the later of two changes when the earlier one is slower to get in line", async () => {
      await prisma.zohoSyncJob.deleteMany({ where: { userId } });
      await enqueueZohoCustomer(userId, customer("Later", { updatedAt: new Date(2_000) }));
      await settled();
      await enqueueZohoCustomer(userId, customer("Earlier", { updatedAt: new Date(1_000) }));
      await settled();
      expect((await line()).payload).toMatchObject({ name: "Later" });
      expect(sentTo("Contacts").join()).not.toContain("Earlier");
    });

    it("sends again what somebody stopped in the middle of", async () => {
      const claim = "stopped";
      await left({ connection: await connected(), claim }, { status: "PROCESSING" });
      await processZohoSyncBatch();
      expect((await line()).status).toBe("PROCESSING");
      await prisma.zohoSyncJob.updateMany({ where: { userId }, data: { updatedAt: new Date(Date.now() - 600_000) } });
      await processZohoSyncBatch();
      expect((await line()).status).toBe("COMPLETED");
    });

    it("leaves a line to whoever took it over", async () => {
      upsertRecord.mockImplementationOnce(async () => {
        const { id, payload } = await line();
        await prisma.zohoSyncJob.update({ where: { id }, data: { payload: { ...(payload as object), claim: "another" } } });
        return "late";
      });
      await left({ connection: await connected() });
      await processZohoSyncBatch();
      expect(await line()).toMatchObject({ status: "PROCESSING", payload: { claim: "another" } });
    });

    it("sends a change that was put in line for the new Zoho just after this looked", async () => {
      await left({ connection: await connected() });
      const { id } = await line();
      const look = prisma.zohoSyncJob.findUnique.bind(prisma.zohoSyncJob);
      let looked = false;
      vi.spyOn(prisma.zohoSyncJob, "findUnique").mockImplementation((async (args: Parameters<typeof look>[0]) => {
        // Another test's line may be in the same batch.
        if (args.where.id === id && !looked) {
          looked = true;
          const connection = await reconnect();
          await prisma.zohoSyncJob.updateMany({ where: { userId }, data: { payload: { ...customer("For the new one"), connection } } });
        }
        return look(args);
      }) as never);
      await processZohoSyncBatch();
      vi.mocked(prisma.zohoSyncJob.findUnique).mockRestore();
      expect(sentTo("Contacts").join()).toContain("For");
      expect((await line()).status).toBe("COMPLETED");
    });

    it("does not rename the company a customer leaves", async () => {
      upsertRecord.mockImplementation(async (module, body) =>
        module === "Accounts" ? (JSON.stringify(body).includes("Acme") ? "acme" : "other") : "ann",
      );
      await enqueueZohoCustomer(userId, customer("Ann", { company: "Acme" }));
      await settled();
      await enqueueZohoCustomer(userId, customer("Ann", { company: "ACME " }));
      await settled();
      await enqueueZohoCustomer(userId, customer("Ann", { company: "Beta" }));
      await settled();
      const accounts = sentTo("Accounts");
      expect(accounts).toHaveLength(3);
      expect(accounts[0]).not.toContain('"id"');
      expect(accounts[1]).toContain('"id":"acme"');
      expect(accounts[2]).not.toContain('"id"');
    });
  });
});
