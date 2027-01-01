/** Which Zoho record a change goes to. Runs only when DATABASE_URL is set. */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const upsertRecord = vi.hoisted(() => vi.fn(async (_module: string, _body: unknown) => "made-there"));
vi.mock("../client", () => ({
  ZohoClient: class {
    upsertRecord = upsertRecord;
  },
}));

import { prisma } from "@/lib/prisma";
import { beginConnection, finishConnection } from "../../connection";
import { enqueueZohoJob, processZohoSyncBatch } from "../queue";

const S = `zoho-queue-${Date.now().toString(36)}`;

describe.skipIf(!process.env.DATABASE_URL)("sending to Zoho", () => {
  let userId = "";
  beforeAll(async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const user = await prisma.user.create({
      data: { email: `${S}@test.local`, role: "ADMIN", subscriptionStatus: "ACTIVE" },
    });
    userId = user.id;
  });
  afterAll(async () => {
    await prisma.zohoSyncJob.deleteMany({ where: { userId } });
    await prisma.integration.deleteMany({ where: { userId } });
    await prisma.user.delete({ where: { id: userId } });
  });

  it("uses Zoho's number for a deal only in the connection it is from", async () => {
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
    const job = { id: `${S}-job`, number: "1", address: "1 St", status: "DRAFT" };
    const key = { integrationId_externalId: { integrationId: zoho.id, externalId: `ra-job:${job.id}` } };
    await prisma.externalJob.create({
      data: { integrationId: zoho.id, externalId: `ra-job:${job.id}`, title: "Sent", rawData: { zohoId: "555" } },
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
      where: { id: zoho.id },
      data: { config: finishConnection(beginConnection()) },
    });
    expect(await sent()).not.toContain('"555"');
    // The number it has there now is used from then on.
    expect((await prisma.externalJob.findUniqueOrThrow({ where: key })).rawData).toEqual({ zohoId: "made-there" });
    expect(await sent()).toContain('"made-there"');
  });
});
