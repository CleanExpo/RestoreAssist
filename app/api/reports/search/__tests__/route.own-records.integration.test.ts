/**
 * The two full-text searches use raw SQL, so the shared rule in
 * lib/auth/own-records is checked here against a real database.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const caller = vi.hoisted(() => ({ id: "" }));
vi.mock("next-auth", () => ({
  getServerSession: async () => ({ user: { id: caller.id } }),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: async () => null }));

import { prisma } from "@/lib/prisma";
import { GET as searchClients } from "@/app/api/clients/search/route";
import { GET as searchReports } from "../route";

const S = `search${Date.now().toString(36)}`;
const LEFT = new Date("2026-09-20T00:00:00Z");
const BEFORE = new Date("2026-09-19T23:59:00Z");
const AFTER = new Date("2026-09-20T00:01:00Z");
let organisationId = "";
let ownerId = "";

const search = async (route: typeof searchReports, path: string) => {
  const res = await route(new NextRequest(`http://localhost/api/${path}/search?q=${S}`));
  expect(res.status).toBe(200);
  return res.json();
};

describe.skipIf(!process.env.DATABASE_URL)("full-text search returns the caller's own records", () => {
  beforeAll(async () => {
    const owner = await prisma.user.create({ data: { email: `${S}-owner@test.local` } });
    ownerId = owner.id;
    const organisation = await prisma.organization.create({
      data: { name: S, ownerId },
    });
    organisationId = organisation.id;
    const user = await prisma.user.create({
      data: {
        email: `${S}@test.local`,
        organizationLeftAt: LEFT,
        organizationLeftId: organisationId,
      },
    });
    caller.id = user.id;
    for (const [name, createdAt] of [["before", BEFORE], ["after", AFTER]] as const) {
      await prisma.client.create({
        data: { name: `${S} ${name}`, email: `${name}-${S}@test.local`, userId: user.id, createdAt },
      });
      await prisma.report.create({
        data: {
          title: `${S} ${name}`,
          clientName: S,
          propertyAddress: "1 St",
          hazardType: "WATER",
          insuranceType: "Building",
          userId: user.id,
          createdAt,
        },
      });
    }
  });

  afterAll(async () => {
    await prisma.report.deleteMany({ where: { userId: caller.id } });
    await prisma.client.deleteMany({ where: { userId: caller.id } });
    await prisma.user.delete({ where: { id: caller.id } });
    await prisma.organization.delete({ where: { id: organisationId } });
    await prisma.user.delete({ where: { id: ownerId } });
  });

  it("reports", async () => {
    const body = await search(searchReports, "reports");
    expect(body.reports.map((r: { title: string }) => r.title)).toEqual([`${S} after`]);
    expect(body.totalCount).toBe(1);
  });

  it("clients", async () => {
    const body = await search(searchClients, "clients");
    expect(body.clients.map((c: { name: string }) => c.name)).toEqual([`${S} after`]);
    expect(body.totalCount).toBe(1);
  });
});
