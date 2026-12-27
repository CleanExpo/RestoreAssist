/**
 * Importing a client against a real database: once however many requests ask,
 * and whole or not at all.
 *
 * Runs only when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const ids = vi.hoisted(() => ({ user: "", integration: "" }));
vi.mock("next-auth", () => ({
  getServerSession: async () => ({ user: { id: ids.user } }),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));

import { prisma } from "@/lib/prisma";
import { POST } from "../route";

const S = `client-once-${Date.now().toString(36)}`;

const send = async (clientIds: string[]) => {
  const res = await POST(
    new NextRequest("http://localhost/api/integrations/oauth/servicem8/clients", {
      method: "POST",
      body: JSON.stringify({ clientIds }),
    }),
    { params: Promise.resolve({ provider: "servicem8" }) },
  );
  return res.json();
};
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
