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
// The email provider: `during` runs while it is holding the message.
const provider = vi.hoisted(() => ({
  during: null as null | (() => Promise<void>),
  error: null as null | { name?: string; message: string },
  sent: 0,
}));
vi.mock("@/lib/email/resolve-platform-config", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isEmailServiceConfigured: () => true,
  resolveFromAddress: () => "accounts@test.local",
}));
vi.mock("@/lib/email/send-transactional", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  sendTransactionalEmail: async () => {
    const step = provider.during;
    provider.during = null;
    await step?.();
    if (provider.error) return { data: null, error: provider.error };
    provider.sent += 1;
    return { data: { id: "email" }, error: null };
  },
}));

import { prisma } from "@/lib/prisma";
import { POST as generateInvoice } from "../route";
import { DELETE as deleteInvoice } from "@/app/api/invoices/[id]/route";
import { POST as sendInvoice } from "@/app/api/invoices/[id]/send/route";
import { POST as saveEstimate } from "@/app/api/estimates/route";
import { POST as askClient } from "@/app/api/reports/[id]/approvals/route";
import { POST as recordAnswer } from "@/app/api/reports/[id]/approvals/[approvalId]/respond/route";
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

const raise = async (inspectionId: string, key = `${S}-${++calls}`) => {
  const res = await generateInvoice(
    new NextRequest(`http://localhost/api/inspections/${inspectionId}/generate-invoice`, {
      method: "POST",
      headers: { "content-type": "application/json", "Idempotency-Key": key },
      body: "{}",
    }),
    { params: Promise.resolve({ id: inspectionId }) },
  );
  return { status: res.status, json: await res.json() };
};
/** The version a person who has just opened the invoice is looking at. */
const versionOf = async (id: string) =>
  (
    await prisma.invoice.findUniqueOrThrow({ where: { id }, select: { updatedAt: true } })
  ).updatedAt.toISOString();
const remove = async (invoiceId: string) =>
  (
    await deleteInvoice(
      new NextRequest(
        `http://localhost/api/invoices/${invoiceId}?expectedUpdatedAt=${encodeURIComponent(await versionOf(invoiceId))}`,
        { method: "DELETE" },
      ),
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
const post = (path: string, body: object = {}) =>
  new NextRequest(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "Idempotency-Key": `${S}-${++calls}` },
    body: JSON.stringify(body),
  });
const send = async (id: string) =>
  (
    await sendInvoice(
      post(`/api/invoices/${id}/send`, { expectedUpdatedAt: await versionOf(id) }),
      { params: Promise.resolve({ id }) },
    )
  ).status;
const invoicesOf = (reportId: string) => prisma.invoice.count({ where: { reportId } });

/** Another invoice on the job's estimate, as the invoice form saves one. */
const billByHand = (
  job: { report: string; estimate: string },
  over: { source?: string; status?: "DRAFT" | "PAID" | "CANCELLED" } = {},
) =>
  prisma.invoice.create({
    data: {
      invoiceNumber: `${S}-hand-${++calls}`,
      userId: ownerId,
      reportId: job.report,
      estimateId: job.estimate,
      source: "estimate",
      customerName: "Client",
      customerEmail: `${S}@client.local`,
      dueDate: new Date(),
      subtotalExGST: 100000,
      gstAmount: 10000,
      totalIncGST: 110000,
      amountDue: 110000,
      ...over,
    },
  });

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
    await prisma.idempotencyRecord.deleteMany({ where: { key: { startsWith: S } } });
    await prisma.user.deleteMany({ where: { id: ownerId } });
  });

  it("raises the job's invoice again after its draft was deleted", async () => {
    const job = await seedJob("again");
    const first = await raise(job.inspection);
    expect(first.status, JSON.stringify(first.json)).toBe(201);
    expect(await statusOf(job.estimate)).toBe("LOCKED");

    expect(await remove(first.json.invoiceId)).toBe(200);
    // The price stays the one the client approved.
    expect(await statusOf(job.estimate)).toBe("LOCKED");

    const second = await raise(job.inspection);
    expect(second.status, JSON.stringify(second.json)).toBe(201);
    expect(second.json.invoiceId).not.toBe(first.json.invoiceId);
    expect(second.json.totalIncGST).toBe(first.json.totalIncGST);
  });

  it("doesn't report a deleted invoice as created when its request is retried", async () => {
    const job = await seedJob("retry");
    const first = await raise(job.inspection, `${S}-one-key`);
    expect((await raise(job.inspection, `${S}-one-key`)).json).toMatchObject({
      invoiceId: first.json.invoiceId,
      reused: true,
    });
    expect(await remove(first.json.invoiceId)).toBe(200);
    const retry = await raise(job.inspection, `${S}-one-key`);
    expect(retry.status).toBe(201);
    expect(retry.json.invoiceId).not.toBe(first.json.invoiceId);
    expect(await invoicesOf(job.report)).toBe(1);
  });

  it("makes one invoice when two people raise it together", async () => {
    const job = await seedJob("together");
    const both = await Promise.all([raise(job.inspection), raise(job.inspection)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 201]);
    expect(await invoicesOf(job.report)).toBe(1);
  });

  it("raises one invoice again after the last two were deleted at once", async () => {
    const job = await seedJob("bulk");
    const first = await raise(job.inspection);
    const { id } = await billByHand(job);
    expect(await Promise.all([remove(first.json.invoiceId), remove(id)])).toEqual([200, 200]);
    expect((await raise(job.inspection)).status).toBe(201);
  });

  it.each([
    ["made by hand", { status: "PAID" as const }],
    ["with another job's tag", { status: "PAID" as const, source: "inspection:other" }],
  ])("never bills the estimate twice while an invoice %s stands", async (name, over) => {
    const job = await seedJob(`second ${name}`);
    const first = await raise(job.inspection);
    const { invoiceNumber } = await billByHand(job, over);
    expect(await remove(first.json.invoiceId)).toBe(200);
    const again = await raise(job.inspection);
    expect(again.status).toBe(409);
    expect(again.json.error.message).toContain(invoiceNumber);
    expect(await invoicesOf(job.report)).toBe(1);
  });

  it("raises a new invoice when the only one was cancelled", async () => {
    const job = await seedJob("cancelled");
    const first = await raise(job.inspection);
    await prisma.invoice.update({
      where: { id: first.json.invoiceId },
      data: { status: "CANCELLED" },
    });
    const second = await raise(job.inspection);
    expect(second.status, JSON.stringify(second.json)).toBe(201);
    expect(second.json.invoiceId).not.toBe(first.json.invoiceId);
  });

  it("shows the claim as invoiced only while the job has an invoice", async () => {
    const job = await seedJob("claim");
    await prisma.claimProgress.create({
      data: { reportId: job.report, inspectionId: job.inspection, currentState: "CLOSEOUT" },
    });
    const state = async () =>
      (await prisma.claimProgress.findUniqueOrThrow({ where: { reportId: job.report } }))
        .currentState;
    const first = await raise(job.inspection);
    expect(await state()).toBe("INVOICE_ISSUED");
    await remove(first.json.invoiceId);
    expect(await state()).toBe("CLOSEOUT");
    await raise(job.inspection);
    expect(await state()).toBe("INVOICE_ISSUED");
  });

  it("holds an invoice while the customer is being sent it", async () => {
    const job = await seedJob("sending");
    const { invoiceId } = (await raise(job.inspection)).json;
    const during: number[] = [];
    provider.during = async () => {
      during.push(await remove(invoiceId), await send(invoiceId));
    };
    const before = provider.sent;
    expect(await send(invoiceId)).toBe(200);
    expect(during).toEqual([409, 409]);
    expect(provider.sent).toBe(before + 1);
    expect(
      (await prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId } })).status,
    ).toBe("SENT");
  });

  it("lets go of an invoice whose email was refused", async () => {
    const job = await seedJob("refused");
    const { invoiceId } = (await raise(job.inspection)).json;
    provider.error = { name: "mailtrap_422", message: "bad address" };
    expect(await send(invoiceId)).toBe(503);
    provider.error = null;
    expect(await remove(invoiceId)).toBe(200);
  });

  it.each(["send_failed", "mailtrap_missing_receipt"])(
    "holds an invoice, with a working link, when nobody can say whether it went (%s)",
    async (name) => {
      const job = await seedJob(`unsure-${name}`);
      const { invoiceId } = (await raise(job.inspection)).json;
      provider.error = { name, message: "no answer" };
      // It stays sent, with a note to check with the customer first.
      expect(await send(invoiceId)).toBe(200);
      provider.error = null;
      expect(await remove(invoiceId)).toBe(409);
      const row = await prisma.invoice.findUniqueOrThrow({ where: { id: invoiceId } });
      expect(row.publicToken).toBeTruthy();
      expect(row.publicTokenExpiresAt!.getTime()).toBeGreaterThan(Date.now());
    },
  );

  it("keeps a payment and a new link that arrive while it is sent again", async () => {
    const job = await seedJob("resend");
    const { invoiceId } = (await raise(job.inspection)).json;
    expect(await send(invoiceId)).toBe(200);
    const fresh = `${S}-fresh-link`;
    provider.during = async () => {
      await prisma.invoice.update({
        where: { id: invoiceId },
        data: { status: "PAID", amountDue: 0, publicToken: fresh },
      });
    };
    expect(await send(invoiceId)).toBe(200);
    expect(
      await prisma.invoice.findUniqueOrThrow({
        where: { id: invoiceId },
        select: { status: true, publicToken: true },
      }),
    ).toEqual({ status: "PAID", publicToken: fresh });
  });

  it("still bills the job when only a variation for extra work is left", async () => {
    const job = await seedJob("variation");
    const first = await raise(job.inspection);
    const extra = await billByHand(job);
    await prisma.invoice.update({
      where: { id: extra.id },
      data: {
        invoiceNumber: `${extra.invoiceNumber}-V`,
        originalInvoiceId: first.json.invoiceId,
      },
    });
    expect(await remove(first.json.invoiceId)).toBe(200);
    expect((await raise(job.inspection)).status).toBe(201);
  });

  it("keeps the claim invoiced until the last bill for the job is gone", async () => {
    const job = await seedJob("claim-hand");
    await prisma.claimProgress.create({
      data: { reportId: job.report, inspectionId: job.inspection, currentState: "CLOSEOUT" },
    });
    const state = async () =>
      (await prisma.claimProgress.findUniqueOrThrow({ where: { reportId: job.report } }))
        .currentState;
    const first = await raise(job.inspection);
    const byHand = await billByHand(job);
    await remove(first.json.invoiceId);
    expect(await state()).toBe("INVOICE_ISSUED");
    await remove(byHand.id);
    expect(await state()).toBe("CLOSEOUT");
  });

  it.each(["REJECTED", "EXPIRED", "WITHDRAWN"])(
    "prices a %s quote again, and only a new yes to the new price approves it",
    async (closed) => {
      const job = await seedJob(`closed-${closed}`, "CLIENT_REVIEW");
      const ask = async () => {
        const res = await askClient(
          post(`/api/reports/${job.report}/approvals`, { approvalType: "COST_ESTIMATE" }),
          { params: Promise.resolve({ id: job.report }) },
        );
        expect(res.status).toBe(201);
        return (await res.json()).approval.id as string;
      };
      const yes = async (approvalId: string) =>
        (
          await recordAnswer(post("/api/respond", { status: "APPROVED" }), {
            params: Promise.resolve({ id: job.report, approvalId }),
          })
        ).status;

      const old = await ask();
      expect(await yes(old)).toBe(200);
      expect(await move(job.estimate, closed)).toBe(200);
      expect(await move(job.estimate, "APPROVED")).toBe(409);
      expect(await move(job.estimate, "DRAFT")).toBe(200);

      const saved = await saveEstimate(
        post("/api/estimates", {
          reportId: job.report,
          lineItems: [
            {
              category: "Labour",
              description: "Make safe",
              qty: 1,
              unit: "item",
              rate: 800,
              subtotal: 800,
            },
          ],
          labourSubtotal: 800,
          subtotalExGST: 800,
          gst: 80,
          totalIncGST: 880,
        }),
      );
      expect(saved.status, JSON.stringify(await saved.json())).toBe(200);
      // The completeness check on the way back to review has its own suite.
      await prisma.estimate.update({
        where: { id: job.estimate },
        data: { status: "CLIENT_REVIEW" },
      });
      expect(await move(job.estimate, "APPROVED")).toBe(409);
      expect(await yes(old)).toBe(404);

      expect(await yes(await ask())).toBe(200);
      expect(await move(job.estimate, "APPROVED")).toBe(200);
      const invoice = await raise(job.inspection);
      expect(invoice.status, JSON.stringify(invoice.json)).toBe(201);
      expect(invoice.json.totalIncGST).toBe(88000);
    },
  );
});
