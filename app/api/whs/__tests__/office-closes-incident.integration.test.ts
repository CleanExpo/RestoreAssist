/**
 * An open incident stops a job being closed, so whoever closes the job can see
 * and close the incident, whoever logged it. Real routes and database: runs
 * only with DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const getServerSession = vi.fn();
vi.mock("next-auth", () => ({ getServerSession: (...a: unknown[]) => getServerSession(...a) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));

import { prisma } from "@/lib/prisma";
import { GET } from "../route";
import { PATCH } from "../[id]/route";
import { POST as addAction } from "../[id]/actions/route";
import { PATCH as changeAction } from "../[id]/actions/[actionId]/route";

const S = `whs-office-${Date.now().toString(36)}`;
const people: Record<string, string> = {};
const orgs: string[] = [];
let incident = "";

const as = (who: string) => getServerSession.mockResolvedValue({ user: { id: people[who], role: "USER" } });
const patch = (body: unknown) =>
  PATCH(new NextRequest(`http://x/api/whs/${incident}`, { method: "PATCH", body: JSON.stringify(body) }), {
    params: Promise.resolve({ id: incident }),
  });
const listed = async () => {
  const { incidents } = await (await GET(new NextRequest("http://x/api/whs"))).json();
  return (incidents as Array<{ id: string }>).some(({ id }) => id === incident);
};

describe.skipIf(!process.env.DATABASE_URL)("an incident on a job the office closes", () => {
  beforeAll(async () => {
    for (const org of ["ours", "theirs"]) {
      const owner = await prisma.user.create({ data: { email: `${S}-${org}@example.test`, name: org, role: "ADMIN" } });
      const made = await prisma.organization.create({ data: { name: `${S} ${org}`, ownerId: owner.id } });
      await prisma.user.update({ where: { id: owner.id }, data: { organizationId: made.id } });
      people[org] = owner.id;
      orgs.push(made.id);
    }
    for (const [who, role] of [["tech", "USER"], ["mate", "USER"], ["manager", "MANAGER"]] as const) {
      const made = await prisma.user.create({
        data: { email: `${S}-${who}@example.test`, name: who, role, organizationId: orgs[0] },
      });
      people[who] = made.id;
    }
    const job = await prisma.inspection.create({
      data: { userId: people.tech, inspectionNumber: S, propertyAddress: "1 Safety St, Brisbane QLD", propertyPostcode: "4000" },
    });
    const made = await prisma.wHSIncident.create({
      data: { userId: people.tech, inspectionId: job.id, incidentType: "Fall", severity: "HIGH", incidentDate: new Date() },
    });
    incident = made.id;
  });

  afterAll(async () => {
    const ids = Object.values(people);
    await prisma.wHSIncident.deleteMany({ where: { userId: { in: ids } } });
    await prisma.inspection.deleteMany({ where: { userId: { in: ids } } });
    await prisma.user.updateMany({ where: { id: { in: ids } }, data: { organizationId: null } });
    await prisma.organization.deleteMany({ where: { id: { in: orgs } } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
  });

  it.each(["theirs", "mate", "manager"])("is out of reach for someone who can't close that job: %s", async (who) => {
    as(who);
    expect(await listed()).toBe(false);
    expect((await patch({ status: "CLOSED" })).status).toBe(404);
  });

  it("is closed by the admin, who can't rewrite what happened", async () => {
    as("ours");
    expect(await listed()).toBe(true);
    expect((await patch({ status: "CLOSED", severity: "LOW" })).status).toBe(403);
    const added = await addAction(
      new NextRequest("http://x", { method: "POST", body: JSON.stringify({ description: "Fit a rail" }) }),
      { params: Promise.resolve({ id: incident }) },
    );
    expect(added.status).toBe(201);
    const action = (await added.json()).action.id;
    const change = (body: unknown) =>
      changeAction(new NextRequest("http://x", { method: "PATCH", body: JSON.stringify(body) }), {
        params: Promise.resolve({ id: incident, actionId: action }),
      });
    expect((await change({ description: "Nothing to do", completed: true })).status).toBe(403);
    expect((await change({ completed: true })).status).toBe(200);
    expect(await prisma.auditLog.count({ where: { entityId: incident, action: { startsWith: "WHS corrective" } } })).toBe(2);
    expect((await patch({ status: "CLOSED" })).status).toBe(200);
    expect(await prisma.wHSIncident.findUnique({ where: { id: incident } })).toMatchObject({ status: "CLOSED", severity: "HIGH" });
    expect(await prisma.auditLog.findFirst({ where: { entityId: incident, action: "WHS incident status changed" } })).toMatchObject({
      userId: people.ours, previousValue: "OPEN", newValue: "CLOSED",
    });
  });

  it("is still the technician's to change", async () => {
    as("tech");
    expect(await listed()).toBe(true);
    expect((await patch({ severity: "MEDIUM" })).status).toBe(200);
    expect(await prisma.auditLog.findFirst({ where: { entityId: incident, action: "WHS incident severity changed" } }))
      .toMatchObject({ previousValue: "HIGH", newValue: "MEDIUM" });
  });

  it("stays with the business it happened in when the technician moves", async () => {
    await prisma.user.update({
      where: { id: people.tech },
      data: { organizationId: orgs[1], organizationLeftId: orgs[0], organizationLeftAt: new Date() },
    });
    as("theirs");
    expect(await listed()).toBe(false);
    expect((await patch({ status: "OPEN" })).status).toBe(404);
  });
});
