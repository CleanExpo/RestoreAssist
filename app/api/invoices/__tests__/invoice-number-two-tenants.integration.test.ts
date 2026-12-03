/**
 * RA-7644 — two businesses each hold INV-0001; team members share owner series.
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
import { POST as postInvoice } from "../route";
import { POST as postCreditNote } from "../credit-notes/route";
import { POST as postVariation } from "../[id]/variations/route";

const S = `ra7644-${Date.now().toString(36)}`;
const ids = {
  ownerA: "",
  ownerB: "",
  mgrA: "",
  orgA: "",
  orgB: "",
  clientA: "",
  invoiceA: "",
};

function as(userId: string) {
  getServerSession.mockResolvedValue({ user: { id: userId } });
}

function createInvoiceBody(extra: Record<string, unknown> = {}) {
  return {
    customerName: "Synthetic Customer",
    customerEmail: "synthetic@example.test",
    dueDate: new Date(Date.now() + 864e5).toISOString(),
    lineItems: [{ description: "Drying", quantity: 1, unitPrice: 10000 }],
    ...extra,
  };
}

function postInv(body: Record<string, unknown>) {
  return postInvoice(
    new NextRequest("http://localhost/api/invoices", {
      method: "POST",
      body: JSON.stringify(createInvoiceBody(body)),
      headers: { "content-type": "application/json" },
    }),
  );
}

describe.skipIf(!process.env.DATABASE_URL)(
  "RA-7644 per-business invoice numbers",
  () => {
    beforeAll(async () => {
      const ownerA = await prisma.user.create({
        data: {
          email: `${S}-a@test.local`,
          role: "ADMIN",
          subscriptionStatus: "TRIAL",
        },
      });
      const ownerB = await prisma.user.create({
        data: {
          email: `${S}-b@test.local`,
          role: "ADMIN",
          subscriptionStatus: "TRIAL",
        },
      });
      const orgA = await prisma.organization.create({
        data: { name: `${S} A`, ownerId: ownerA.id, country: "AU" },
      });
      const orgB = await prisma.organization.create({
        data: { name: `${S} B`, ownerId: ownerB.id, country: "AU" },
      });
      const mgrA = await prisma.user.create({
        data: {
          email: `${S}-mgr@test.local`,
          role: "MANAGER",
          subscriptionStatus: "TRIAL",
          organizationId: orgA.id,
        },
      });
      await prisma.user.update({
        where: { id: ownerA.id },
        data: { organizationId: orgA.id },
      });
      await prisma.user.update({
        where: { id: ownerB.id },
        data: { organizationId: orgB.id },
      });

      ids.ownerA = ownerA.id;
      ids.ownerB = ownerB.id;
      ids.mgrA = mgrA.id;
      ids.orgA = orgA.id;
      ids.orgB = orgB.id;
      ids.clientA = (
        await prisma.client.create({
          data: {
            name: "Client A",
            email: `${S}-c@example.test`,
            userId: ownerA.id,
          },
        })
      ).id;
    });

    afterAll(async () => {
      const users = [ids.ownerA, ids.ownerB, ids.mgrA].filter(Boolean);
      await prisma.creditNote.deleteMany({ where: { userId: { in: users } } });
      await prisma.invoice.deleteMany({ where: { userId: { in: users } } });
      await prisma.billingSeriesSequence.deleteMany({
        where: {
          seriesKey: { in: [ids.ownerA, ids.ownerB].filter(Boolean) },
        },
      });
      await prisma.client.deleteMany({ where: { userId: { in: users } } });
      await prisma.user.updateMany({
        where: { id: { in: users } },
        data: { organizationId: null },
      });
      await prisma.organization.deleteMany({
        where: { id: { in: [ids.orgA, ids.orgB].filter(Boolean) } },
      });
      await prisma.user.deleteMany({ where: { id: { in: users } } });
    });

    it("two business owners each receive INV-0001", async () => {
      as(ids.ownerA);
      const a = await postInv({});
      expect(a.status).toBe(201);
      const aNum = (await a.json()).invoice.invoiceNumber;
      expect(aNum).toBe("INV-0001");

      as(ids.ownerB);
      const b = await postInv({});
      expect(b.status).toBe(201);
      const bNum = (await b.json()).invoice.invoiceNumber;
      expect(bNum).toBe("INV-0001");

      const collision = await prisma.invoice.count({
        where: { invoiceNumber: "INV-0001" },
      });
      expect(collision).toBe(2);
    });

    it("a manager continues the owner's invoice series", async () => {
      as(ids.mgrA);
      const res = await postInv({ clientId: ids.clientA });
      expect(res.status).toBe(201);
      const num = (await res.json()).invoice.invoiceNumber;
      expect(num).toBe("INV-0002");
    });

    it("issues a credit note CN-0001 in the same business series", async () => {
      as(ids.ownerA);
      const inv = await prisma.invoice.findFirst({
        where: { userId: ids.ownerA },
        orderBy: { createdAt: "asc" },
      });
      expect(inv).toBeTruthy();
      ids.invoiceA = inv!.id;

      const res = await postCreditNote(
        new NextRequest("http://localhost/api/invoices/credit-notes", {
          method: "POST",
          body: JSON.stringify({
            invoiceId: ids.invoiceA,
            reason: "ADJUSTMENT",
            lineItems: [{ description: "Adjustment", quantity: 1, unitPrice: 1000 }],
          }),
          headers: { "content-type": "application/json" },
        }),
      );
      expect(res.status).toBe(201);
      expect((await res.json()).creditNote.creditNoteNumber).toBe("CN-0001");
    });

    it("manager can create a variation on the owner's invoice", async () => {
      as(ids.mgrA);
      const res = await postVariation(
        new NextRequest(
          `http://localhost/api/invoices/${ids.invoiceA}/variations`,
          {
            method: "POST",
            body: JSON.stringify({
              lineItems: [
                { description: "Manager variation", quantity: 1, unitPrice: 25 },
              ],
            }),
            headers: { "content-type": "application/json" },
          },
        ),
        { params: Promise.resolve({ id: ids.invoiceA }) },
      );
      const body = await res.json();
      expect(body.variation?.invoiceNumber ?? body.invoice?.invoiceNumber).toBe(
        "INV-0003-V",
      );
    });
  },
);