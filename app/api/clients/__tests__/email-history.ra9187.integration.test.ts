/**
 * RA-9187 on a real database: the migration's column, the queries both routes
 * send, and rows left untouched. Runs only with DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const getServerSession = vi.fn();
vi.mock("next-auth", () => ({
  getServerSession: (...a: unknown[]) => getServerSession(...a),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));

import { prisma } from "@/lib/prisma";
import { GET as getTimeline } from "../[id]/timeline/route";
import { GET as getActivity } from "@/app/api/inspections/[id]/activity/route";

const HAS_DB = !!process.env.DATABASE_URL;
const S = `ra9187-${Date.now().toString(36)}`;
const ids = { owner: "", colleague: "", org: "", a: "", b: "", twin: "", job: "" };
const at = (id: string) => ({ params: Promise.resolve({ id }) });
const req = () => new NextRequest("http://localhost/x");

async function history(clientId: string): Promise<string[]> {
  const res = await getTimeline(req(), at(clientId));
  expect(res.status).toBe(200);
  return (await res.json()).events
    .filter((e: { kind: string }) => e.kind === "email_sent")
    .map((e: { at: string }) => e.at.slice(0, 10));
}

describe.skipIf(!HAS_DB)("RA-9187 email history, on a database", () => {
  beforeAll(async () => {
    const owner = await prisma.user.create({
      data: { email: `${S}-owner@test.local`, role: "ADMIN" },
    });
    ids.owner = owner.id;
    const org = await prisma.organization.create({
      data: { name: S, ownerId: owner.id },
    });
    ids.org = org.id;
    await prisma.user.update({
      where: { id: owner.id },
      data: { organizationId: org.id },
    });
    const colleague = await prisma.user.create({
      data: {
        email: `${S}-colleague@test.local`,
        role: "USER",
        organizationId: org.id,
      },
    });
    ids.colleague = colleague.id;
    const client = async (key: "a" | "b" | "twin", email: string, userId: string) => {
      const row = await prisma.client.create({
        data: { name: key, email, userId, createdAt: new Date("2026-01-01") },
      });
      ids[key] = row.id;
    };
    await client("a", `${S}-a@test.local`, owner.id);
    await client("b", `${S}-B@test.local`, owner.id);
    await client("twin", `${S}-b@test.local`, colleague.id);
    const job = await prisma.inspection.create({
      data: {
        userId: owner.id,
        clientId: ids.b,
        inspectionNumber: S,
        propertyAddress: "1 Test St",
        propertyPostcode: "4000",
      },
    });
    ids.job = job.id;
    const sent = (day: string, recipient: string, recipientClientId?: string) => ({
      inspectionId: job.id,
      channel: "EMAIL",
      eventType: "STEP_TRANSITION",
      status: "SENT",
      recipient,
      recipientClientId,
      idempotencyKey: `${S}-${day}`,
      createdAt: new Date(`2026-03-${day}`),
    });
    await prisma.clientCommsLog.createMany({
      data: [
        sent("01", `${S}-a@test.local`),
        sent("02", `${S}-a@test.local`, ids.a),
        sent("03", `${S}-b@test.local`),
        sent("04", `${S}-b@test.local`, ids.b),
      ],
    });
    getServerSession.mockResolvedValue({ user: { id: owner.id } });
  });

  afterAll(async () => {
    await prisma.inspection.deleteMany({ where: { id: ids.job } });
    await prisma.client.deleteMany({
      where: { userId: { in: [ids.owner, ids.colleague] } },
    });
    await prisma.user.updateMany({
      where: { id: { in: [ids.owner, ids.colleague] } },
      data: { organizationId: null },
    });
    await prisma.organization.deleteMany({ where: { id: ids.org } });
    await prisma.user.deleteMany({
      where: { id: { in: [ids.owner, ids.colleague] } },
    });
  });

  it("client A keeps both emails sent before the job moved", async () => {
    expect(await history(ids.a)).toEqual(["2026-03-02", "2026-03-01"]);
  });

  it("client B has only the email recorded as theirs; the shared address is on nobody's history", async () => {
    expect(await history(ids.b)).toEqual(["2026-03-04"]);
    expect(await history(ids.twin)).toEqual([]);
  });

  it("the job shows all four, one marked as not recorded, and no row is rewritten", async () => {
    const res = await getActivity(req(), at(ids.job));
    const actions = (await res.json()).activity.map(
      (a: { action: string }) => a.action,
    );
    expect(actions).toHaveLength(4);
    expect(
      actions.filter((a: string) => a.includes("client not recorded")),
    ).toHaveLength(1);
    await expect(
      prisma.clientCommsLog.count({
        where: { inspectionId: ids.job, recipientClientId: null },
      }),
    ).resolves.toBe(2);
  });
});
