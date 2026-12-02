/**
 * RA-7644 — concurrent issuers in one business get distinct numbers.
 *
 * Requires DATABASE_URL (`npm run test:db`).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const getServerSession = vi.fn();
vi.mock("next-auth", () => ({
  getServerSession: (...a: unknown[]) => getServerSession(...a),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));

import { prisma } from "@/lib/prisma";
import { POST } from "../route";

const S = `ra7644-conc-${Date.now().toString(36)}`;

function as(userId: string) {
  getServerSession.mockResolvedValue({ user: { id: userId } });
}

function postInv(userId: string) {
  as(userId);
  return POST(
    new NextRequest("http://localhost/api/invoices", {
      method: "POST",
      body: JSON.stringify({
        customerName: "Concurrent Customer",
        customerEmail: "conc@example.test",
        dueDate: new Date(Date.now() + 864e5).toISOString(),
        lineItems: [{ description: "Line", quantity: 1, unitPrice: 5000 }],
      }),
      headers: { "content-type": "application/json" },
    }),
  );
}

describe.skipIf(!process.env.DATABASE_URL)(
  "RA-7644 concurrent invoice numbering",
  () => {
    let ownerId = "";
    let mgrId = "";

    beforeAll(async () => {
      const owner = await prisma.user.create({
        data: {
          email: `${S}-owner@test.local`,
          role: "ADMIN",
          subscriptionStatus: "TRIAL",
        },
      });
      const org = await prisma.organization.create({
        data: { name: `${S} Org`, ownerId: owner.id, country: "AU" },
      });
      const mgr = await prisma.user.create({
        data: {
          email: `${S}-mgr@test.local`,
          role: "MANAGER",
          subscriptionStatus: "TRIAL",
          organizationId: org.id,
        },
      });
      await prisma.user.update({
        where: { id: owner.id },
        data: { organizationId: org.id },
      });
      ownerId = owner.id;
      mgrId = mgr.id;
    });

    afterAll(async () => {
      const users = [ownerId, mgrId].filter(Boolean);
      await prisma.invoice.deleteMany({ where: { userId: { in: users } } });
      await prisma.billingSeriesSequence.deleteMany({
        where: { seriesKey: ownerId },
      });
      await prisma.user.updateMany({
        where: { id: { in: users } },
        data: { organizationId: null },
      });
      await prisma.organization.deleteMany({ where: { ownerId } });
      await prisma.user.deleteMany({ where: { id: { in: users } } });
    });

    it("two simultaneous creates yield INV-0001 and INV-0002 for one series", async () => {
      const [a, b] = await Promise.all([postInv(ownerId), postInv(mgrId)]);
      expect(a.status).toBe(201);
      expect(b.status).toBe(201);
      const n1 = (await a.json()).invoice.invoiceNumber;
      const n2 = (await b.json()).invoice.invoiceNumber;
      expect(new Set([n1, n2])).toEqual(new Set(["INV-0001", "INV-0002"]));
      expect(
        await prisma.invoice.count({ where: { seriesKey: ownerId } }),
      ).toBe(2);
    });
  },
);