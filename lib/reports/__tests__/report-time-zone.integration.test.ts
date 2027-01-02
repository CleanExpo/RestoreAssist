/** A report's dates stay those of the business it was made for. Skipped without DATABASE_URL. */
import { afterAll, beforeAll, expect, it } from "vitest";
import { prisma } from "@/lib/prisma";
import { MAKERS_TIME_ZONE, timeZoneReader } from "@/lib/reports/report-time-zone";

const HAS_DB = !!process.env.DATABASE_URL;
const S = `zones-${Date.now().toString(36)}`;
const day = (ago: number) => new Date(Date.now() - ago * 86_400_000);
let owner = "";
let maker = "";
let perth = "";
let sydney = "";

beforeAll(async () => {
  if (!HAS_DB) return;
  owner = (await prisma.user.create({ data: { email: `${S}-owner@test.local`, role: "ADMIN" } })).id;
  const business = async (name: string, timezone: string) =>
    (await prisma.organization.create({ data: { name: `${S}-${name}`, ownerId: owner, timezone } })).id;
  perth = await business("first", "Australia/Perth");
  sydney = await business("second", "Australia/Sydney");
  maker = (await prisma.user.create({
    data: { email: `${S}-maker@test.local`, role: "USER", organizationId: perth, createdAt: day(40) },
  })).id;
  await prisma.userInvite.create({
    data: {
      token: S, email: `${S}-maker@test.local`, role: "USER", organizationId: perth, createdById: owner,
      expiresAt: day(20), createdAt: day(31), usedAt: day(30), acceptedUserId: maker, acceptanceProvider: "password",
    } as never,
  });
});
afterAll(async () => {
  if (!HAS_DB) return;
  await prisma.userInvite.deleteMany({ where: { token: S } });
  await prisma.user.updateMany({ where: { id: maker }, data: { organizationId: null } });
  await prisma.organization.deleteMany({ where: { id: { in: [perth, sydney] } } });
  await prisma.user.deleteMany({ where: { id: { in: [owner, maker] } } });
});

it.skipIf(!HAS_DB)("keeps a report's time zone when its maker leaves, and when they join another business", async () => {
  const zoneOf = async (createdAt: Date) =>
    timeZoneReader()({
      userId: maker, createdAt,
      user: await prisma.user.findUniqueOrThrow({ where: { id: maker }, select: MAKERS_TIME_ZONE }),
    });
  const made = day(20);
  expect(await zoneOf(made)).toBe("Australia/Perth");
  const move = (organizationId: string | null) =>
    prisma.user.update({
      where: { id: maker }, data: { organizationId, organizationLeftId: perth, organizationLeftAt: day(10) },
    });
  await move(null);
  expect(await zoneOf(made)).toBe("Australia/Perth");
  await move(sydney);
  expect(await zoneOf(made)).toBe("Australia/Perth");
  expect(await zoneOf(day(1))).toBe("Australia/Sydney");
});
