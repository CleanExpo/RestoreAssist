/**
 * A job has one estimate, against a real database, when two people price it at
 * the same moment. Mocks cannot show this.
 *
 * Runs only when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const ids = vi.hoisted(() => ({ user: "", job: "" }));
vi.mock("next-auth", () => ({ getServerSession: async () => ({ user: { id: ids.user } }) }));
vi.mock("next-auth/next", () => ({ getServerSession: async () => ({ user: { id: ids.user } }) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/pulse/notify-client-change", () => ({ notifyClientStepChange: vi.fn() }));

import { prisma } from "@/lib/prisma";
import { POST as generate } from "@/app/api/inspections/[id]/cost-estimates/route";

const S = `priced-${Date.now().toString(36)}`;
const price = () =>
  generate(
    new NextRequest(`http://localhost/api/inspections/${ids.job}/cost-estimates`, {
      method: "POST", body: JSON.stringify({ replace: true }),
    }),
    { params: Promise.resolve({ id: ids.job }) },
  );
const lines = () => prisma.costEstimate.count({ where: { inspectionId: ids.job } });

describe.skipIf(!process.env.DATABASE_URL)("one estimate for a job", () => {
  beforeAll(async () => {
    const user = await prisma.user.create({
      data: { email: `${S}@test.local`, role: "ADMIN", subscriptionStatus: "ACTIVE" },
    });
    ids.user = user.id;
    const org = await prisma.organization.create({ data: { name: S, ownerId: user.id, country: "AU" } });
    await prisma.user.update({ where: { id: user.id }, data: { organizationId: org.id } });
    const job = await prisma.inspection.create({
      data: {
        inspectionNumber: S, userId: user.id, propertyAddress: "1 Test St", propertyPostcode: "4000", status: "SCOPED",
        scopeItems: { create: { itemType: "install_air_movers", description: "Air movers", quantity: 2, unit: "day" } },
      },
    });
    ids.job = job.id;
  });

  afterAll(async () => {
    if (!ids.user) return;
    await prisma.auditLog.deleteMany({ where: { inspectionId: ids.job } });
    await prisma.inspection.deleteMany({ where: { userId: ids.user } });
    await prisma.user.update({ where: { id: ids.user }, data: { organizationId: null } });
    await prisma.organization.deleteMany({ where: { ownerId: ids.user } });
    await prisma.user.delete({ where: { id: ids.user } });
  });

  it("is what two people get who price it together", async () => {
    expect((await price()).status).toBe(201);
    const once = await lines();
    expect(once).toBeGreaterThan(0);
    await prisma.costEstimate.deleteMany({ where: { inspectionId: ids.job } });

    let answers: Promise<Response[]>;
    await prisma.$transaction(async (tx) => {
      // Holds the job, so that both are under way before either is finished.
      await tx.$queryRaw`SELECT "id" FROM "Inspection" WHERE "id" = ${ids.job} FOR UPDATE`;
      answers = Promise.all([price(), price()]);
      await expect
        .poll(async () => {
          const [{ n }] = await prisma.$queryRaw<{ n: bigint }[]>`
            SELECT count(*) AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%nspection%'`;
          return Number(n);
        }, { timeout: 8_000 })
        .toBeGreaterThanOrEqual(2);
    }, { timeout: 15_000 });
    expect((await answers!).map(({ status }) => status)).toEqual([201, 201]);
    expect(await lines()).toBe(once);
  });
});
