/**
 * The claims page reads everything through its own transaction. With a single
 * connection to the database, a lookup that asks for a second one waits for
 * the first until both give up. Skipped without DATABASE_URL.
 */
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { Pool } from "pg";

const h = vi.hoisted(() => ({ userId: "" }));
vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("next-auth", () => ({ getServerSession: async () => ({ user: { id: h.userId, role: "ADMIN" } }) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));

import { prisma } from "@/lib/prisma";
import ClaimsIndexPage from "../page";

const S = `one-connection-${Date.now().toString(36)}`;
const day = (ago: number) => new Date(Date.now() - ago * 86_400_000);
const people: string[] = [];
const orgs: string[] = [];
const pool = process.env.DATABASE_URL
  ? new Pool({ connectionString: process.env.DATABASE_URL, max: 1, connectionTimeoutMillis: 2_000 })
  : undefined;
// The client takes this pool instead of making its own of five.
const before = { pool: globalThis.pgPool, client: globalThis.prisma };

beforeAll(async () => {
  if (!pool) return;
  globalThis.pgPool = pool;
  globalThis.prisma = undefined;
  const owner = await prisma.user.create({ data: { email: `${S}-owner@test.local`, role: "ADMIN" } });
  const other = await prisma.user.create({ data: { email: `${S}-other@test.local`, role: "ADMIN" } });
  const org = await prisma.organization.create({ data: { name: S, ownerId: owner.id } });
  const first = await prisma.organization.create({ data: { name: `${S}-first`, ownerId: other.id } });
  await prisma.user.update({ where: { id: owner.id }, data: { organizationId: org.id } });
  const joined = await prisma.user.create({
    data: { email: `${S}-joined@test.local`, role: "USER", organizationId: org.id, organizationLeftId: first.id, organizationLeftAt: day(10) },
  });
  const left = await prisma.user.create({
    data: { email: `${S}-left@test.local`, role: "USER", organizationLeftId: org.id, organizationLeftAt: day(2) },
  });
  people.push(owner.id, other.id, joined.id, left.id);
  orgs.push(org.id, first.id);
  h.userId = owner.id;
  const invite = (userId: string, organizationId: string, usedAt: Date) =>
    prisma.userInvite.create({
      data: {
        token: `${S}-${userId}`, email: `${userId}@test.local`, role: "USER", organizationId, createdById: owner.id,
        expiresAt: day(0), createdAt: new Date(usedAt.getTime() - 86_400_000), usedAt, acceptedUserId: userId, acceptanceProvider: "password",
      },
    });
  await invite(joined.id, first.id, day(30));
  await invite(left.id, org.id, day(30));
  for (const [address, userId, createdAt] of [
    ["1 Ours St", joined.id, day(5)], ["2 Theirs St", joined.id, day(20)], ["3 Leaver St", left.id, day(20)],
  ] as const) {
    await prisma.report.create({
      data: {
        title: address, clientName: "Client", propertyAddress: `${address} ${S}`, hazardType: "WATER", insuranceType: "HOME",
        userId, createdAt, claimProgress: { create: {} },
      } as never,
    });
  }
});

afterAll(async () => {
  if (!pool) return;
  await prisma.claimProgress.deleteMany({ where: { report: { userId: { in: people } } } });
  await prisma.report.deleteMany({ where: { userId: { in: people } } });
  await prisma.user.updateMany({ where: { id: { in: people } }, data: { organizationId: null } });
  await prisma.organization.deleteMany({ where: { id: { in: orgs } } });
  await prisma.user.deleteMany({ where: { id: { in: people } } });
  await pool.end();
  globalThis.pgPool = before.pool;
  globalThis.prisma = before.client;
});

it.skipIf(!pool)("reads a whole business over one connection", async () => {
  const html = renderToStaticMarkup(await ClaimsIndexPage()).replaceAll("<!-- -->", "");
  expect(html).toContain("All claims across the workspace");
  expect(html).toContain("2 total");
  expect(html).toContain("1 Ours St");
  expect(html).toContain("3 Leaver St");
  expect(html).not.toContain("2 Theirs St");
});
