/**
 * Importing a client against a real database: once however many requests ask,
 * and whole or not at all.
 *
 * Runs only when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { Prisma } from "@prisma/client";

const ids = vi.hoisted(() => ({ user: "", integration: "" }));
vi.mock("next-auth", () => ({
  getServerSession: async () => ({ user: { id: ids.user } }),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));

import { prisma } from "@/lib/prisma";
import { POST } from "../route";
import { listSyncedClients, listSyncedJobs } from "@/lib/synced-data/list";
import { ZohoClient } from "@/lib/integrations/zoho/client";
import {
  saveSyncedClients as keepClients,
  saveSyncedJobs as keepJobs,
  syncOwner,
} from "@/lib/integrations/save-synced";
import { importSourceOf } from "@/lib/integrations/synced-marks";
import { unimportedPage } from "@/lib/integrations/unimported";
import { ownRecords } from "@/lib/auth/own-records";

const S = `client-once-${Date.now().toString(36)}`;

const send = async (clientIds: string[], sameAs?: Record<string, string>) => {
  const shown = await prisma.externalClient.findMany({
    where: { integrationId: ids.integration, externalId: { in: clientIds } },
  });
  const rows = Object.fromEntries(shown.map((row) => [row.externalId, row.id]));
  const res = await POST(
    new NextRequest("http://localhost/api/integrations/oauth/servicem8/clients", {
      method: "POST",
      body: JSON.stringify({ clientIds, rows, sameAs }),
    }),
    { params: Promise.resolve({ provider: "servicem8" }) },
  );
  return res.json();
};
/** A sync that began to read its list just now. */
const saveSyncedClients = async (id: string, rows: Parameters<typeof keepClients>[2]) =>
  keepClients(id, await syncOwner(id), rows, new Date());
const saveSyncedJobs = async (id: string, rows: Parameters<typeof keepJobs>[2]) =>
  keepJobs(id, await syncOwner(id), rows, new Date());
/** The first page of what is offered from this connection. */
const listOf = async (
  kind: "clients" | "jobs",
  connected: Parameters<typeof importSourceOf>[0] & { id: string; workspaceId: string | null },
  own: Awaited<ReturnType<typeof ownRecords>>,
) =>
  unimportedPage(
    kind,
    { ...connected, source: importSourceOf(connected, "Xero") },
    own,
    { after: null, take: 10 },
    async (_tx, rows) => rows,
  );
const add = (externalId: string, email: string) =>
  prisma.externalClient.create({
    data: { integrationId: ids.integration, externalId, name: externalId, email, rawData: {} },
  });

describe.skipIf(!process.env.DATABASE_URL)("importing clients", () => {
  beforeAll(async () => {
    const user = await prisma.user.create({
      data: { email: `${S}@test.local`, role: "ADMIN", subscriptionStatus: "ACTIVE" },
    });
    ids.user = user.id;
    const integration = await prisma.integration.create({
      data: { userId: user.id, provider: "SERVICEM8", name: "ServiceM8", status: "CONNECTED" },
    });
    ids.integration = integration.id;
  });
  afterAll(async () => {
    await prisma.workspace.deleteMany({ where: { ownerId: ids.user } });
    if (ids.user) await prisma.user.delete({ where: { id: ids.user } });
  });

  it("makes one client when the same one is sent twice at once", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const row = await add("jane", "jane@example.com");
    const sent = await Promise.all([send(["jane"]), send(["jane"]), send(["jane"])]);
    expect(sent.map((r) => r.imported)).toEqual([1, 1, 1]);
    const clients = await prisma.client.findMany({ where: { userId: ids.user } });
    expect(clients).toHaveLength(1);
    expect(
      (await prisma.externalClient.findUniqueOrThrow({ where: { id: row.id } })).contactId,
    ).toBe(clients[0].id);
  });

  it("reports the second of two people who share a mailbox", async () => {
    await add("front desk", "office@example.com");
    await add("manager", "office@example.com");
    const body = await send(["front desk", "manager"]);
    expect(body).toMatchObject({ imported: 1, failed: 1 });
    expect(body.errors[0].error).toContain("same email as");
    expect(
      await prisma.client.count({ where: { userId: ids.user, email: "office@example.com" } }),
    ).toBe(1);
  });

  it("links one of two people who share a mailbox when both are sent at once", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await prisma.client.create({
      data: { userId: ids.user, name: "Day", email: "shared@example.com" },
    });
    for (const [email, names] of [
      ["shared@example.com", ["day", "night"]],
      ["unseen@example.com", ["early", "late"]],
    ] as const) {
      for (const name of names) await add(name, email);
      const sent = await Promise.all(names.map((name) => send([name])));
      expect(sent.map((r) => r.imported).sort()).toEqual([0, 1]);
      const linked = await prisma.externalClient.findMany({
        where: { externalId: { in: [...names] }, contactId: { not: null } },
      });
      expect(linked).toHaveLength(1);
    }
  });

  it("keeps details kept here, and fills in only the blank ones", async () => {
    const kept = await prisma.client.create({
      data: { userId: ids.user, name: "Kept Name", email: "kept@example.com", phone: "0400 000 000", address: "" },
    });
    await add("kept", "kept@example.com");
    await prisma.externalClient.updateMany({
      where: { externalId: "kept" },
      data: { name: "KEPT  name", phone: "0499 999 999", address: "9 New Rd" },
    });
    expect(await send(["kept"])).toMatchObject({ imported: 1, failed: 0 });
    expect(await prisma.client.findUnique({ where: { id: kept.id } })).toMatchObject({
      name: "Kept Name",
      phone: "0400 000 000",
      address: "9 New Rd",
    });
  });

  it("gives a client to the jobs of theirs that were imported first", async () => {
    await prisma.externalClient.create({
      data: {
        integrationId: ids.integration,
        externalId: "came-later",
        name: "Late Client",
        email: "came-later@example.com",
        rawData: {},
      },
    });
    const kept = await prisma.client.create({
      data: { userId: ids.user, name: "Chosen Here", email: "chosen@example.com" },
    });
    const reports = [];
    for (const over of [{ clientName: "To be completed" }, { clientName: "Typed" }, { clientId: kept.id, clientName: "Chosen Here" }]) {
      const report = await prisma.report.create({
        data: {
          userId: ids.user,
          title: "Job",
          description: "",
          propertyAddress: "1 Example St",
          hazardType: "Water",
          insuranceType: "UNKNOWN",
          ...over,
        },
      });
      reports.push(report.id);
      await prisma.externalJob.create({
        data: {
          integrationId: ids.integration,
          externalId: `late-${report.id}`,
          title: "Job",
          clientExternalId: "came-later",
          claimId: report.id,
          rawData: {},
        },
      });
    }
    expect(await send(["came-later"])).toMatchObject({ imported: 1, failed: 0 });
    const { contactId } = await prisma.externalClient.findFirstOrThrow({
      where: { integrationId: ids.integration, externalId: "came-later" },
    });
    const after = await Promise.all(
      reports.map((id) =>
        prisma.report.findUniqueOrThrow({
          where: { id },
          select: { clientId: true, clientName: true },
        }),
      ),
    );
    expect(after).toEqual([
      { clientId: contactId, clientName: "Late Client" },
      // Only whoever typed that knows who they meant.
      { clientId: null, clientName: "Typed" },
      { clientId: kept.id, clientName: "Chosen Here" },
    ]);
    await prisma.report.deleteMany({ where: { id: { in: reports } } });
  });

  it("does not give a client to a job a sync has just moved to someone else", async () => {
    await add("moved from", "moved-from@example.com");
    const report = await prisma.report.create({
      data: {
        userId: ids.user,
        title: "Job",
        description: "",
        clientName: "To be completed",
        propertyAddress: "1 Example St",
        hazardType: "Water",
        insuranceType: "UNKNOWN",
      },
    });
    const job = await prisma.externalJob.create({
      data: {
        integrationId: ids.integration,
        externalId: `moved-${report.id}`,
        title: "Job",
        clientExternalId: "moved from",
        claimId: report.id,
        rawData: {},
      },
    });
    let sent!: ReturnType<typeof send>;
    await prisma.$transaction(async (tx) => {
      await tx.externalJob.update({ where: { id: job.id }, data: { clientExternalId: "moved to" } });
      sent = send(["moved from"]);
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect(await sent).toMatchObject({ imported: 1, failed: 0 });
    expect(await prisma.report.findUniqueOrThrow({ where: { id: report.id } })).toMatchObject({
      clientId: null,
      clientName: "To be completed",
    });
    await prisma.report.delete({ where: { id: report.id } });
  });

  const connectZoho = () =>
    prisma.integration.create({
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

  it("does not replace details kept here when Zoho syncs again", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const zoho = await connectZoho();
    const client = new ZohoClient(zoho.id);
    const incoming = (over: object = {}) => ({
      externalId: "contact:1",
      name: "Zoho Name",
      email: "Zed@Example.com",
      phone: "1",
      address: "1 Zoho St",
      ...over,
    });
    const list = vi.spyOn(client, "fetchClients");
    list.mockResolvedValue([incoming(), incoming({ externalId: "contact:2", name: "Same Mailbox" })]);
    await client.syncClients();
    const made = await prisma.client.findFirstOrThrow({
      where: { userId: ids.user, email: "zed@example.com" },
    });
    expect(made).toMatchObject({ name: "Zoho Name", phone: "1" });

    // Corrected here, email and all.
    await prisma.client.update({
      where: { id: made.id },
      data: { name: "Corrected", phone: "2", address: null, email: "new@example.com" },
    });
    list.mockResolvedValue([incoming({ address: "2 Zoho St" })]);
    await client.syncClients();
    expect(await prisma.client.findUnique({ where: { id: made.id } })).toMatchObject({
      name: "Corrected",
      phone: "2",
      address: "2 Zoho St",
      email: "new@example.com",
    });
    expect(
      await prisma.client.count({ where: { userId: ids.user, email: "zed@example.com" } }),
    ).toBe(0);
    const links = await prisma.externalClient.findMany({
      where: { integrationId: zoho.id },
      orderBy: { externalId: "asc" },
      select: { contactId: true },
    });
    expect(links).toEqual([{ contactId: made.id }, { contactId: null }]);
  });

  it("makes the client again when it was deleted as the import reached it", async () => {
    const old = await prisma.client.create({
      data: { userId: ids.user, name: "Going", email: "going@example.com" },
    });
    await prisma.externalClient.create({
      data: {
        integrationId: ids.integration,
        externalId: "going",
        name: "Going",
        email: "going@example.com",
        rawData: {},
      },
    });
    // Holds the row, so the import finds the client and then waits for it.
    let sent!: ReturnType<typeof send>;
    await prisma.$transaction(async (tx) => {
      await tx.client.delete({ where: { id: old.id } });
      sent = send(["going"]);
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect(await sent).toMatchObject({ imported: 1, failed: 0 });
    const made = await prisma.client.findFirstOrThrow({
      where: { userId: ids.user, email: "going@example.com" },
    });
    expect(made.id).not.toBe(old.id);
    expect(
      await prisma.externalClient.findFirst({ where: { externalId: "going", integrationId: ids.integration } }),
    ).toMatchObject({ contactId: made.id });
  });

  it("does not link a client whose email was corrected as the import reached it", async () => {
    const other = await prisma.client.create({
      data: { userId: ids.user, name: "Mistyped", email: "mistyped@example.com" },
    });
    await add("mistyped", "mistyped@example.com");
    let sent!: ReturnType<typeof send>;
    await prisma.$transaction(async (tx) => {
      await tx.client.update({ where: { id: other.id }, data: { email: "corrected@example.com" } });
      sent = send(["mistyped"]);
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect(await sent).toMatchObject({ imported: 1, failed: 0 });
    const link = await prisma.externalClient.findFirstOrThrow({
      where: { externalId: "mistyped", integrationId: ids.integration },
    });
    expect(link.contactId).toBeTruthy();
    expect(link.contactId).not.toBe(other.id);
  });

  it("makes a synced client again when it was deleted as the sync reached it", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const zoho = await connectZoho();
    const client = new ZohoClient(zoho.id);
    vi.spyOn(client, "fetchClients").mockResolvedValue([
      { externalId: "contact:gone", name: "Gone", email: "gone@example.com", phone: "1", rawData: {} },
    ]);
    await client.syncClients();
    const linkedTo = async () =>
      (await prisma.externalClient.findFirstOrThrow({
        where: { integrationId: zoho.id, externalId: "contact:gone" },
      })).contactId;
    const old = (await linkedTo())!;
    let synced!: Promise<number>;
    await prisma.$transaction(async (tx) => {
      await tx.client.delete({ where: { id: old } });
      synced = client.syncClients();
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    await synced;
    const now = (await linkedTo())!;
    expect(now).not.toBe(old);
    expect(await prisma.client.count({ where: { id: now } })).toBe(1);
  });

  it("names a client made from a lead after the person, not the job", async () => {
    const zoho = await connectZoho();
    const client = new ZohoClient(zoho.id);
    vi.spyOn(client, "fetchJobs").mockResolvedValue([
      {
        externalId: "lead:1",
        title: "Burst pipe at Unit 4",
        rawData: { Email: "lead@example.com", First_Name: "Jo", Last_Name: "Mock" },
      },
    ]);
    await client.syncJobs();
    expect(
      await prisma.client.findFirst({ where: { userId: ids.user, email: "lead@example.com" } }),
    ).toMatchObject({ name: "Jo Mock" });
    await prisma.historicalJob.deleteMany({ where: { tenantId: ids.user } });
  });

  /** A job that was imported before anybody knew who it was for. */
  const importedJob = async (integrationId: string, externalId: string, clientExternalId: string | null, clientName: string) => {
    const report = await prisma.report.create({
      data: {
        userId: ids.user,
        title: "Job",
        description: "",
        clientName,
        propertyAddress: "1 Example St",
        hazardType: "Water",
        insuranceType: "UNKNOWN",
      },
    });
    await prisma.externalJob.create({
      data: { integrationId, externalId, title: "Job", clientExternalId, claimId: report.id, rawData: {} },
    });
    return () =>
      prisma.report.findUniqueOrThrow({
        where: { id: report.id },
        select: { clientName: true, client: { select: { name: true } } },
      });
  };

  it("gives a Zoho customer, or a lead, to the job imported before them", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const zoho = await connectZoho();
    const client = new ZohoClient(zoho.id);
    const deal = await importedJob(zoho.id, "deal:9", "contact:9", "Old Name");
    const lead = await importedJob(zoho.id, "lead:9", null, "To be completed");
    // Kept here under another name, and the report shows the one it came with.
    const kept = await prisma.client.create({
      data: { userId: ids.user, name: "Kept Here", email: "Nine@Example.com" },
    });
    vi.spyOn(client, "fetchClients").mockResolvedValue([
      { externalId: "contact:9", name: "Old Name", email: "nine@example.com" },
    ]);
    vi.spyOn(client, "fetchJobs").mockResolvedValue([
      {
        externalId: "lead:9",
        title: "Burst pipe",
        clientExternalId: "lead:9",
        rawData: { Email: "lead9@example.com", Full_Name: "Jo Lead" },
      },
      { externalId: "deal:9", title: "Job", clientExternalId: "contact:9", rawData: {} },
    ]);
    await client.syncClients();
    await client.syncJobs();
    // Named otherwise here, so it waits for somebody to say they are the same.
    expect(await deal()).toEqual({ clientName: "Old Name", client: null });
    await prisma.externalClient.updateMany({
      where: { integrationId: zoho.id, externalId: "contact:9" },
      data: { contactId: kept.id },
    });
    await client.syncClients();
    expect(await deal()).toEqual({ clientName: "Kept Here", client: { name: "Kept Here" } });
    expect(await lead()).toEqual({ clientName: "Jo Lead", client: { name: "Jo Lead" } });
    expect(
      await prisma.client.count({
        where: { userId: ids.user, email: { equals: "nine@example.com", mode: "insensitive" } },
      }),
    ).toBe(1);

    // The contact is taken off a deal in Zoho.
    vi.spyOn(client, "fetchJobs").mockResolvedValue([{ externalId: "deal:9", title: "Job", rawData: {} }]);
    await client.syncJobs();
    expect(
      await prisma.externalJob.findFirst({ where: { integrationId: zoho.id, externalId: "deal:9" } }),
    ).toMatchObject({ clientExternalId: null });
    await prisma.report.deleteMany({ where: { userId: ids.user } });
    await prisma.historicalJob.deleteMany({ where: { tenantId: ids.user } });
  });

  it("knows a mailbox in capitals, and a second person in it from another system", async () => {
    const zoho = await connectZoho();
    const mailbox = await prisma.client.create({
      data: { userId: ids.user, name: "Ann Mock", email: "Front_Desk@Example.com" },
    });
    // The database would read "_" as any letter. This is another mailbox.
    await prisma.client.create({
      data: { userId: ids.user, name: "Other", email: "front-desk@example.com" },
    });
    await prisma.externalClient.create({
      data: { integrationId: zoho.id, externalId: "contact:ann", name: "Ann Mock", contactId: mailbox.id, rawData: {} },
    });
    await add("Bob Mock", "front_desk@example.com");
    const bob = await send(["Bob Mock"]);
    expect(bob).toMatchObject({ imported: 0, failed: 1 });
    expect(bob.errors[0].error).toContain("same email as Ann Mock");
    // The same person, brought in from both systems.
    await add("ann  mock", "front_desk@example.com");
    expect(await send(["ann  mock"])).toMatchObject({ imported: 1, failed: 0 });
    expect(
      await prisma.externalClient.count({ where: { contactId: mailbox.id } }),
    ).toBe(2);
  });

  it("asks before linking to a client typed in here under another name", async () => {
    const ann = await prisma.client.create({
      data: { userId: ids.user, name: "Ann Typed", email: "typed@example.com" },
    });
    await add("Bob Synced", "typed@example.com");
    const asked = await send(["Bob Synced"]);
    expect(asked).toMatchObject({ success: false, imported: 0, failed: 1 });
    expect(asked.errors[0].match).toEqual({
      clientId: ann.id,
      name: "Ann Typed",
      incoming: "Bob Synced",
      proof: expect.any(String),
    });
    const link = () =>
      prisma.externalClient.findFirstOrThrow({
        where: { integrationId: ids.integration, externalId: "Bob Synced" },
        select: { contactId: true },
      });
    // Only the answer to this very question links them.
    for (const answer of ["another", ann.id]) {
      expect(await send(["Bob Synced"], { "Bob Synced": answer })).toMatchObject({ imported: 0 });
    }
    expect(await link()).toEqual({ contactId: null });
    expect(await send(["Bob Synced"], { "Bob Synced": asked.errors[0].match.proof })).toMatchObject({
      imported: 1,
    });
    expect(await link()).toEqual({ contactId: ann.id });
  });

  it("uses the email a sync has just corrected", async () => {
    const wrong = await prisma.client.create({
      data: { userId: ids.user, name: "Meg", email: "meg-old@example.com" },
    });
    const row = await add("Meg", "meg-old@example.com");
    let sent!: ReturnType<typeof send>;
    await prisma.$transaction(async (tx) => {
      await tx.externalClient.update({ where: { id: row.id }, data: { email: "meg-new@example.com" } });
      sent = send(["Meg"]);
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect(await sent).toMatchObject({ imported: 1, failed: 0 });
    const { contactId } = await prisma.externalClient.findUniqueOrThrow({ where: { id: row.id } });
    expect(contactId).not.toBe(wrong.id);
    expect(await prisma.client.findUnique({ where: { id: contactId! } })).toMatchObject({
      email: "meg-new@example.com",
    });
  });

  it("keeps an unlinked report on the name its job came with, however that changes", async () => {
    const base = { externalId: "c-ann", email: "c-ann@example.com", phone: "1", address: "1 St" };
    await saveSyncedClients(ids.integration, [
      { ...base, name: "Ann" },
      { externalId: "c-bob", name: "Bob" },
    ]);
    const renamed = await importedJob(ids.integration, "j-renamed", "c-ann", "Ann");
    const typed = await importedJob(ids.integration, "j-typed", "c-ann", "Somebody");
    const moved = await importedJob(ids.integration, "j-moved", "c-ann", "Ann");
    const taken = await importedJob(ids.integration, "j-taken", "c-ann", "Ann");
    await saveSyncedJobs(ids.integration, [
      { externalId: "j-moved", title: "Job", clientExternalId: "c-bob" },
      { externalId: "j-taken", title: "Job" },
    ]);
    await saveSyncedClients(ids.integration, [{ externalId: "c-ann", name: "Annabel" }]);
    const named = async () =>
      (await Promise.all([renamed(), typed(), moved(), taken()])).map((report) => [
        report.clientName,
        report.client?.name ?? null,
      ]);
    expect(await named()).toEqual([
      ["Annabel", null],
      ["Somebody", null],
      // Their report is this customer's, whoever has the job there now.
      ["Ann", null],
      ["Ann", null],
    ]);
    expect(await send(["c-ann"])).toMatchObject({ imported: 1 });
    expect(await named()).toEqual([
      ["Annabel", "Annabel"],
      ["Somebody", null],
      // Their report is this customer's, whoever has the job there now.
      ["Ann", null],
      ["Ann", null],
    ]);
    // What the other system cleared is cleared here.
    expect(
      await prisma.externalClient.findFirst({
        where: { integrationId: ids.integration, externalId: "c-ann" },
      }),
    ).toMatchObject({ email: null, phone: null, address: null });
    await prisma.report.deleteMany({ where: { userId: ids.user } });
  });

  it("does not link a client whose name was corrected as the import reached it", async () => {
    const other = await prisma.client.create({
      data: { userId: ids.user, name: "Ann", email: "renamed@example.com" },
    });
    await add("ann", "renamed@example.com");
    let sent!: ReturnType<typeof send>;
    await prisma.$transaction(async (tx) => {
      await tx.client.update({ where: { id: other.id }, data: { name: "Bob" } });
      sent = send(["ann"]);
      await new Promise((resolve) => setTimeout(resolve, 300));
    });
    expect((await sent).errors[0].match).toMatchObject({ clientId: other.id, name: "Bob" });
  });

  it("finds a mailbox however many others look like it", async () => {
    await prisma.client.createMany({
      data: [
        ...Array.from({ length: 50 }, (_, i) => ({
          userId: ids.user,
          name: `Desk ${i}`,
          email: `front${String(i).padStart(2, "0")}desk@example.com`,
          createdAt: new Date(2020, 0, 1),
        })),
        { userId: ids.user, name: "Underscore", email: "Front__desk@example.com" },
      ],
    });
    await add("underscore", "front__desk@example.com");
    expect(await send(["underscore"])).toMatchObject({ imported: 1, failed: 0 });
    const link = await prisma.externalClient.findFirstOrThrow({
      where: { externalId: "underscore", integrationId: ids.integration },
      select: { contactId: true },
    });
    expect(
      await prisma.client.findUnique({ where: { id: link.contactId! }, select: { name: true } }),
    ).toEqual({ name: "Underscore" });
  });

  it("names a report after the right customer when a job moves as one is renamed", async () => {
    const people = (first: string, second: string) => [
      { externalId: "same-a", name: first },
      { externalId: "same-b", name: second },
    ];
    const waitThen = async (
      change: (tx: Prisma.TransactionClient) => Promise<unknown>,
      sync: () => Promise<unknown>,
    ) => {
      let synced!: Promise<unknown>;
      await prisma.$transaction(async (tx) => {
        await change(tx);
        synced = sync();
        await new Promise((resolve) => setTimeout(resolve, 300));
      });
      await synced;
    };
    await saveSyncedClients(ids.integration, people("Ann", "Ann"));
    const report = await importedJob(ids.integration, "j-same", "same-a", "Ann");
    // The job goes to the other Ann while the first is renamed.
    await waitThen(
      (tx) =>
        tx.externalJob.updateMany({
          where: { integrationId: ids.integration, externalId: "j-same" },
          data: { clientExternalId: "same-b" },
        }),
      () => saveSyncedClients(ids.integration, people("Annabel", "Ann")),
    );
    expect((await report()).clientName).toBe("Ann");
    await prisma.report.deleteMany({ where: { userId: ids.user } });
  });

  it("renames reports for more customers at once than there are connections", async () => {
    const all = Array.from({ length: 8 }, (_, i) => `busy-${i}`);
    const sync = (name: string) =>
      Promise.all(
        all.map((externalId) => saveSyncedClients(ids.integration, [{ externalId, name }])),
      );
    await sync("Before");
    const reports = [];
    for (const id of all) reports.push(await importedJob(ids.integration, `j-${id}`, id, "Before"));
    await sync("After");
    for (const report of reports) expect((await report()).clientName).toBe("After");
    await prisma.report.deleteMany({ where: { userId: ids.user } });
  });

  it("clears a synced job's details when the other system does", async () => {
    const job = { externalId: "j-clear", title: "Job" };
    await saveSyncedJobs(ids.integration, [
      { ...job, status: "PAID", address: "1 St", description: "Wet", clientExternalId: "c-bob" },
    ]);
    await saveSyncedJobs(ids.integration, [job]);
    expect(
      await prisma.externalJob.findFirst({
        where: { integrationId: ids.integration, externalId: "j-clear" },
      }),
    ).toMatchObject({ status: null, address: null, description: null, clientExternalId: null });
  });

  it("links a synced customer only to a client this account can open", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const day = 86_400_000;
    const now = Date.now();
    const zoho = await connectZoho();
    const business = await prisma.organization.create({
      data: { name: `${S} business`, ownerId: ids.user },
    });
    const made = await prisma.client.create({
      data: {
        userId: ids.user,
        name: "Theirs",
        email: "theirs@example.com",
        createdAt: new Date(now - 5 * day),
      },
    });
    await prisma.externalClient.create({
      data: { integrationId: zoho.id, externalId: "contact:t", name: "Theirs", email: "theirs@example.com", contactId: made.id, rawData: {} },
    });
    const before = await prisma.user.findUniqueOrThrow({ where: { id: ids.user } });
    await prisma.user.update({
      where: { id: ids.user },
      data: { organizationLeftAt: new Date(now - day), organizationLeftId: business.id },
    });
    try {
      const own = await ownRecords(ids.user);
      expect(own.NOT).toBeDefined();
      const client = new ZohoClient(zoho.id);
      vi.spyOn(client, "fetchClients").mockResolvedValue([
        { externalId: "contact:t", name: "Theirs", email: "theirs@example.com", phone: "5" },
      ]);
      await client.syncClients();
      expect(await prisma.client.findUnique({ where: { id: made.id } })).toMatchObject({ phone: null });
      // And the list agrees that it is not in.
      const listed = await listOf("clients", zoho, own);
      expect(listed.total).toBe(
        await prisma.externalClient.count({ where: { integrationId: zoho.id } }),
      );
    } finally {
      await prisma.user.update({
        where: { id: ids.user },
        data: {
          organizationLeftAt: before.organizationLeftAt,
          organizationLeftId: before.organizationLeftId,
        },
      });
      await prisma.organization.delete({ where: { id: business.id } });
    }
  });

  it("offers a job and a client again once their copies are deleted", async () => {
    const xero = await prisma.integration.create({
      data: {
        userId: ids.user,
        provider: "XERO",
        name: "Xero",
        status: "CONNECTED",
        tenantId: `${S}-tenant`,
        accessToken: "synthetic",
        refreshToken: "synthetic",
      },
    });
    const report = await importedJob(xero.id, "job", null, "Jo");
    const client = await prisma.client.create({
      data: { userId: ids.user, name: "Jo", email: "jo-copy@example.com" },
    });
    await prisma.externalClient.create({
      data: { integrationId: xero.id, externalId: "jo", name: "Jo", contactId: client.id, rawData: {} },
    });
    const list = { userId: ids.user, source: "xero" as const, page: 1, limit: 10 };
    const offered = async () => [
      (await listSyncedJobs(list)).items.map((row) => row.canImport),
      (await listSyncedClients(list)).items.map((row) => row.canImport),
    ];
    await report();
    expect(await offered()).toEqual([[false], [false]]);
    // In another workspace the import would not find them, so neither does this.
    const workspace = await prisma.workspace.create({
      data: { name: S, slug: S.toLowerCase(), ownerId: ids.user },
    });
    await prisma.report.updateMany({ where: { userId: ids.user }, data: { workspaceId: workspace.id } });
    await prisma.client.update({ where: { id: client.id }, data: { workspaceId: workspace.id } });
    expect(await offered()).toEqual([[true], [true]]);
    for (const kind of ["clients", "jobs"] as const) {
      expect(
        await listOf(kind, xero, await ownRecords(ids.user)),
      ).toMatchObject({ total: 1 });
    }
    await prisma.report.deleteMany({ where: { userId: ids.user } });
    await prisma.client.delete({ where: { id: client.id } });
    expect(await offered()).toEqual([[true], [true]]);
  });

  it("leaves no client behind when the link cannot be saved", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    await add("sam", "sam@example.com");
    const rule = `"${S.replace(/\W/g, "_")}_no_link"`;
    await prisma.$executeRawUnsafe(
      `ALTER TABLE "ExternalClient" ADD CONSTRAINT ${rule} CHECK ("name" <> 'sam' OR "contactId" IS NULL) NOT VALID`,
    );
    try {
      expect(await send(["sam"])).toMatchObject({ imported: 0, failed: 1 });
    } finally {
      await prisma.$executeRawUnsafe(`ALTER TABLE "ExternalClient" DROP CONSTRAINT ${rule}`);
    }
    expect(
      await prisma.client.count({ where: { userId: ids.user, email: "sam@example.com" } }),
    ).toBe(0);
  });
});
