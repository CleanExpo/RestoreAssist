/**
 * RA-8878: the report prefill returns the job's client only to a caller who can
 * reach that client. A job linked to another organisation's client (a bad link,
 * or a link made before the writers checked ownership) must not hand that
 * client's name or contact to whoever can open the job.
 *
 * Runs only when DATABASE_URL is set (`npm run test:db`, or under
 * ephemeral_db.py). Session is mocked; Prisma and the tenancy helpers are real.
 * Every value is synthetic.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const getServerSession = vi.fn();
vi.mock("next-auth", () => ({
  getServerSession: (...a: unknown[]) => getServerSession(...a),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));

import { prisma } from "@/lib/prisma";
import { GET } from "../report-prefill/route";

const S = `ra8878-${Date.now().toString(36)}`;
const ids = {
  owner: "",
  outsiderOwner: "",
  ownClient: "",
  foreignClient: "",
  inspectionId: "",
  orgs: [] as string[],
};

async function prefillAs(userId: string) {
  getServerSession.mockResolvedValue({ user: { id: userId } });
  const res = await GET(
    new NextRequest(`http://localhost/api/inspections/${ids.inspectionId}/report-prefill`),
    { params: Promise.resolve({ id: ids.inspectionId }) },
  );
  return { status: res.status, body: await res.json() };
}

async function linkClient(clientId: string) {
  await prisma.inspection.update({ where: { id: ids.inspectionId }, data: { clientId } });
}

describe.skipIf(!process.env.DATABASE_URL)("RA-8878: report prefill client reach", () => {
  beforeAll(async () => {
    const owner = await prisma.user.create({
      data: { email: `${S}-owner@test.local`, role: "ADMIN", subscriptionStatus: "TRIAL" },
    });
    const outsiderOwner = await prisma.user.create({
      data: { email: `${S}-outsider@test.local`, role: "ADMIN", subscriptionStatus: "TRIAL" },
    });
    ids.owner = owner.id;
    ids.outsiderOwner = outsiderOwner.id;
    const orgA = await prisma.organization.create({
      data: { name: `${S} A`, ownerId: owner.id, country: "AU" },
    });
    const orgB = await prisma.organization.create({
      data: { name: `${S} B`, ownerId: outsiderOwner.id, country: "AU" },
    });
    ids.orgs = [orgA.id, orgB.id];
    await prisma.user.update({ where: { id: owner.id }, data: { organizationId: orgA.id } });
    await prisma.user.update({ where: { id: outsiderOwner.id }, data: { organizationId: orgB.id } });

    ids.ownClient = (await prisma.client.create({
      data: { name: `${S} Own Client`, email: `${S}-own@client.test`, phone: "0400 000 001", userId: owner.id },
    })).id;
    ids.foreignClient = (await prisma.client.create({
      data: { name: `${S} Foreign Client`, email: `${S}-foreign@client.test`, phone: "0400 000 002", userId: outsiderOwner.id },
    })).id;

    ids.inspectionId = (await prisma.inspection.create({
      data: {
        inspectionNumber: `${S}-insp`,
        propertyAddress: "7 Prefill St",
        propertyPostcode: "4000",
        userId: owner.id,
        claimType: "WATER",
        claimNumber: `${S}-CLM`,
        insurerTemplateId: "QBE",
      },
    })).id;
  });

  afterAll(async () => {
    if (ids.inspectionId) {
      await prisma.inspection.delete({ where: { id: ids.inspectionId } }).catch(() => {});
    }
    await prisma.client.deleteMany({ where: { id: { in: [ids.ownClient, ids.foreignClient].filter(Boolean) } } }).catch(() => {});
    const users = [ids.owner, ids.outsiderOwner].filter(Boolean);
    await prisma.user.updateMany({ where: { id: { in: users } }, data: { organizationId: null } }).catch(() => {});
    await prisma.organization.deleteMany({ where: { id: { in: ids.orgs } } }).catch(() => {});
    await prisma.user.deleteMany({ where: { id: { in: users } } }).catch(() => {});
  });

  it("returns the owner's own client with the job's claim number and insurer", async () => {
    await linkClient(ids.ownClient);
    const { status, body } = await prefillAs(ids.owner);
    expect(status).toBe(200);
    expect(body.fields.clientName).toBe(`${S} Own Client`);
    expect(body.fields.clientContactDetails).toBe(`0400 000 001, ${S}-own@client.test`);
    expect(body.fields.claimReferenceNumber).toBe(`${S}-CLM`);
    expect(body.fields.insurerName).toBe("QBE Insurance Australia");
  });

  it("never returns another organisation's client linked to the job", async () => {
    await linkClient(ids.foreignClient);
    const { status, body } = await prefillAs(ids.owner);
    expect(status).toBe(200);
    expect(body.fields).not.toHaveProperty("clientName");
    expect(body.fields).not.toHaveProperty("clientContactDetails");
    expect(JSON.stringify(body)).not.toContain("Foreign Client");
    expect(JSON.stringify(body)).not.toContain(ids.foreignClient);
    expect(body.fields.claimReferenceNumber).toBe(`${S}-CLM`);
    expect(body.unavailable).toBeUndefined();
  });
});
