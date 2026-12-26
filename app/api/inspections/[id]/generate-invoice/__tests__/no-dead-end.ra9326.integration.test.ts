/**
 * RA-9326: a job can always get back to an invoice.
 *
 * 1. Deleting the draft invoice of a job lets the office raise it again.
 * 2. A quote that was rejected, expired or withdrawn can be priced again, and
 *    only a client yes to the new total approves it.
 *
 * Real routes on a real database. Only the session and the notices are
 * replaced. Runs only with DATABASE_URL (CI Unit Tests job, npm run test:db).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const getServerSession = vi.fn();
vi.mock("next-auth", () => ({
  getServerSession: (...a: unknown[]) => getServerSession(...a),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/pulse/notify-client-change", () => ({
  notifyClientStepChange: async () => undefined,
}));
vi.mock("@/lib/lifecycle/subscribers/next-action", () => ({
  onNextAction: async () => undefined,
}));

import { prisma } from "@/lib/prisma";
import { POST as generateInvoice } from "../route";
import { DELETE as deleteInvoice } from "@/app/api/invoices/[id]/route";
import { PATCH as changeStatus } from "@/app/api/estimates/[id]/status/route";

const S = `ra9326-${Date.now().toString(36)}`;
let ownerId = "";
let orgId = "";
let calls = 0;

async function seedJob(tag: string, status: "APPROVED" | "CLIENT_REVIEW" = "APPROVED") {
  const client = await prisma.client.create({
    data: { userId: ownerId, name: `Client ${tag}`, email: `${S}-${tag}@client.local` },
  });
  const report = await prisma.report.create({
    data: {
      userId: ownerId,
      clientId: client.id,
      title: `${S} ${tag}`,
      clientName: client.name,
      propertyAddress: "1 Invoice St, Brisbane QLD",
      hazardType: "WATER",
      insuranceType: "Building",
    },
  });
  const inspection = await prisma.inspection.create({
    data: {
      userId: ownerId,
      reportId: report.id,
      clientId: client.id,
      inspectionNumber: `${S}-${tag}`,
      propertyAddress: "1 Invoice St, Brisbane QLD",
      propertyPostcode: "4000",
      claimType: "WATER",
      status: "SUBMITTED",
      signedAt: new Date(),
    },
  });
  const estimate = await prisma.estimate.create({
    data: {
      reportId: report.id,
      userId: ownerId,
      createdBy: ownerId,
      updatedBy: ownerId,
      status,
      totalIncGST: 1100,
      lineItems: {
        create: {
          category: "Labour",
          description: "Make safe",
          qty: 1,
          unit: "item",
          rate: 1000,
          subtotal: 1000,
          createdBy: ownerId,
        },
      },
    },
  });
  return { inspection: inspection.id, report: report.id, estimate: estimate.id };
}

const raise = async (inspectionId: string) => {
  const res = await generateInvoice(
    new NextRequest(`http://localhost/api/inspections/${inspectionId}/generate-invoice`, {
      method: "POST",
      headers: { "content-type": "application/json", "Idempotency-Key": `${S}-${++calls}` },
      body: "{}",
    }),
    { params: Promise.resolve({ id: inspectionId }) },
  );
  return { status: res.status, json: await res.json() };
};
const remove = async (invoiceId: string) =>
  (
    await deleteInvoice(
      new NextRequest(`http://localhost/api/invoices/${invoiceId}`, { method: "DELETE" }),
      { params: Promise.resolve({ id: invoiceId }) },
    )
  ).status;
const move = async (estimateId: string, status: string) =>
  (
    await changeStatus(
      new NextRequest(`http://localhost/api/estimates/${estimateId}/status`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status }),
      }),
      { params: Promise.resolve({ id: estimateId }) },
    )
  ).status;
const statusOf = async (id: string) =>
  (await prisma.estimate.findUniqueOrThrow({ where: { id }, select: { status: true } })).status;

describe.skipIf(!process.env.DATABASE_URL)("RA-9326 no dead ends on the way to an invoice", () => {
  beforeAll(async () => {
    const owner = await prisma.user.create({
      data: {
        email: `${S}@test.local`,
        role: "ADMIN",
        subscriptionStatus: "ACTIVE",
        subscriptionPlan: "Monthly Plan",
      },
    });
    ownerId = owner.id;
    const org = await prisma.organization.create({
      data: { name: S, ownerId, country: "AU" },
    });
    orgId = org.id;
    await prisma.user.update({ where: { id: ownerId }, data: { organizationId: orgId } });
    getServerSession.mockResolvedValue({ user: { id: ownerId, name: "Owner", role: "ADMIN" } });
  });

  afterAll(async () => {
    const mine = { where: { userId: ownerId } };
    await prisma.invoice.deleteMany(mine);
    await prisma.inspection.deleteMany(mine);
    await prisma.estimate.deleteMany(mine);
    await prisma.report.deleteMany(mine);
    await prisma.organization.deleteMany({ where: { id: orgId } });
    await prisma.user.deleteMany({ where: { id: ownerId } });
  });

  it("raises the job's invoice again after its draft was deleted", async () => {
    const job = await seedJob("again");
    const first = await raise(job.inspection);
    expect(first.status, JSON.stringify(first.json)).toBe(201);
    expect(await statusOf(job.estimate)).toBe("LOCKED");

    expect(await remove(first.json.invoiceId)).toBe(200);
    expect(await statusOf(job.estimate)).toBe("APPROVED");

    const second = await raise(job.inspection);
    expect(second.status, JSON.stringify(second.json)).toBe(201);
    expect(second.json.invoiceId).not.toBe(first.json.invoiceId);
    expect(second.json.totalIncGST).toBe(first.json.totalIncGST);
  });

  it("keeps the estimate locked while another invoice of the job is left", async () => {
    const job = await seedJob("two");
    const first = await raise(job.inspection);
    const { id } = await prisma.invoice.create({
      data: {
        invoiceNumber: `${S}-second`,
        userId: ownerId,
        reportId: job.report,
        estimateId: job.estimate,
        source: `inspection:${job.inspection}`,
        customerName: "Client",
        customerEmail: `${S}@client.local`,
        dueDate: new Date(),
        subtotalExGST: 100,
        gstAmount: 10,
        totalIncGST: 110,
        amountDue: 110,
      },
    });
    expect(await remove(first.json.invoiceId)).toBe(200);
    expect(await statusOf(job.estimate)).toBe("LOCKED");
    expect(await remove(id)).toBe(200);
    expect(await statusOf(job.estimate)).toBe("APPROVED");
  });

  it("leaves the estimate alone when the deleted invoice was made by hand", async () => {
    const job = await seedJob("hand");
    await prisma.estimate.update({ where: { id: job.estimate }, data: { status: "LOCKED" } });
    const { id } = await prisma.invoice.create({
      data: {
        invoiceNumber: `${S}-hand`,
        userId: ownerId,
        reportId: job.report,
        estimateId: job.estimate,
        source: "estimate",
        customerName: "Client",
        customerEmail: `${S}@client.local`,
        dueDate: new Date(),
        subtotalExGST: 100,
        gstAmount: 10,
        totalIncGST: 110,
        amountDue: 110,
      },
    });
    expect(await remove(id)).toBe(200);
    expect(await statusOf(job.estimate)).toBe("LOCKED");
  });

  it.each(["REJECTED", "EXPIRED", "WITHDRAWN"])(
    "prices a %s quote again, and an old yes without a figure does not approve the new price",
    async (closed) => {
      const job = await seedJob(`closed-${closed}`, "CLIENT_REVIEW");
      const yes = await prisma.reportApproval.create({
        data: {
          reportId: job.report,
          approvalType: "COST_ESTIMATE",
          status: "APPROVED",
          respondedAt: new Date(),
          amount: null,
        },
      });
      expect(await move(job.estimate, closed)).toBe(200);
      expect(await move(job.estimate, "APPROVED")).toBe(409);
      expect(await move(job.estimate, "DRAFT")).toBe(200);

      // The office prices it again and takes it back to the client.
      await prisma.estimate.update({
        where: { id: job.estimate },
        data: { totalIncGST: 880, status: "CLIENT_REVIEW", version: { increment: 1 } },
      });
      expect(await move(job.estimate, "APPROVED")).toBe(409);

      await prisma.reportApproval.update({ where: { id: yes.id }, data: { amount: 880 } });
      expect(await move(job.estimate, "APPROVED")).toBe(200);
      const invoice = await raise(job.inspection);
      expect(invoice.status, JSON.stringify(invoice.json)).toBe(201);
      expect(invoice.json.totalIncGST).toBe(88000);
    },
  );
});
