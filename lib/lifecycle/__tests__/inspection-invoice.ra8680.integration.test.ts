/**
 * RA-8680: which invoice is the job's, on a real database through the real
 * routes. The mocked tests assert the query; this one asserts what it finds.
 *
 * The owner invoices the job (POST /api/inspections/[id]/generate-invoice).
 * Another account then holds a newer, PAID invoice on the same report with the
 * same source tag, which POST /api/invoices can write. That row must neither
 * unlock the close nor reach the close summary, and the owner's own invoice,
 * once paid, must do both.
 *
 * Prisma, tenancy, the money rule and the state machine are not mocked. The
 * session, the AI model call and the side effects of a close are replaced.
 * Runs only with DATABASE_URL (CI Unit Tests job, npm run test:db).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const getServerSession = vi.fn();
vi.mock("next-auth", () => ({
  getServerSession: (...a: unknown[]) => getServerSession(...a),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
const callAIProvider = vi.fn();
vi.mock("@/lib/ai-provider", () => ({
  getLatestAIIntegration: async () => ({
    id: "pc_test",
    name: "Anthropic Claude",
    apiKey: "sk-ant-synthetic",
    provider: "anthropic",
  }),
  callAIProvider: (...a: unknown[]) => callAIProvider(...a),
}));
vi.mock("@/lib/pulse/notify-client-change", () => ({
  notifyClientStepChange: async () => undefined,
}));
vi.mock("@/lib/lifecycle/subscribers/next-action", () => ({
  onNextAction: async () => undefined,
}));
vi.mock("@/lib/queue/exportClosedJobToBYOKStorage", () => ({
  exportClosedJobToBYOKStorage: async () => ({ storageKey: null }),
}));
vi.mock("@/lib/analytics/deriveRestorationIncident", () => ({
  deriveRestorationIncident: async () => undefined,
}));
vi.mock("@/lib/integrations/zoho/queue", () => ({
  scheduleZohoInspectionPush: () => undefined,
}));
vi.mock("@/lib/pulse/review-ask", () => ({
  dispatchReviewAskNotification: async () => undefined,
}));

import { prisma } from "@/lib/prisma";
import { buildCloseSummary } from "@/lib/ai/lifecycle/on-close";
import { POST as generateInvoice } from "@/app/api/inspections/[id]/generate-invoice/route";
import { POST as closeJob } from "@/app/api/inspections/[id]/close/route";

const HAS_DB = !!process.env.DATABASE_URL;
const S = `ra8680-${Date.now().toString(36)}`;
const ids = { owner: "", other: "", inspection: "", report: "", own: "" };

const post = (path: string, key: string, body: object = {}) =>
  new NextRequest(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "Idempotency-Key": key },
    body: JSON.stringify(body),
  });

async function asOwner<T>(run: () => Promise<T>) {
  getServerSession.mockResolvedValue({
    user: { id: ids.owner, name: "Owner", role: "ADMIN" },
  });
  return run();
}

async function close(key: string) {
  const res = await asOwner(() =>
    closeJob(
      post(`/api/inspections/${ids.inspection}/close`, key, {
        closeSummary: "Works complete.",
      }),
      { params: Promise.resolve({ id: ids.inspection }) },
    ),
  );
  return { status: res.status, json: await res.json() };
}

async function draftAndPrompt() {
  callAIProvider.mockClear();
  const result = await buildCloseSummary({
    inspectionId: ids.inspection,
    userId: ids.owner,
  });
  expect(result.ok).toBe(true);
  expect(callAIProvider).toHaveBeenCalledTimes(1);
  return callAIProvider.mock.calls[0][1].prompt as string;
}

describe.skipIf(!HAS_DB)("RA-8680 the job's own invoice, on a database", () => {
  beforeAll(async () => {
    callAIProvider.mockResolvedValue("Job complete.");
    const account = (name: string) =>
      prisma.user.create({
        data: {
          email: `${S}-${name}@test.local`,
          role: "ADMIN",
          subscriptionStatus: "ACTIVE",
          subscriptionPlan: "Monthly Plan",
          creditsRemaining: 10,
        },
      });
    const owner = await account("owner");
    const other = await account("other");
    // Financial writes need a business with a country.
    const business = await prisma.organization.create({
      data: { name: `${S} business`, ownerId: owner.id, country: "AU" },
    });
    await prisma.user.update({
      where: { id: owner.id },
      data: { organizationId: business.id },
    });
    const client = await prisma.client.create({
      data: { userId: owner.id, name: "Client", email: `${S}@client.local` },
    });
    const report = await prisma.report.create({
      data: {
        userId: owner.id,
        clientId: client.id,
        title: `${S} report`,
        clientName: "Client",
        propertyAddress: "1 Invoice St, Brisbane QLD",
        hazardType: "WATER",
        insuranceType: "Building",
        status: "COMPLETED",
      },
    });
    const inspection = await prisma.inspection.create({
      data: {
        userId: owner.id,
        reportId: report.id,
        inspectionNumber: `${S}-1`,
        propertyAddress: "1 Invoice St, Brisbane QLD",
        propertyPostcode: "4000",
        claimType: "WATER",
        status: "SUBMITTED",
        signedAt: new Date(),
      },
    });
    await prisma.estimate.create({
      data: {
        reportId: report.id,
        userId: owner.id,
        createdBy: owner.id,
        updatedBy: owner.id,
        status: "APPROVED",
        totalIncGST: 1100,
        lineItems: {
          create: {
            category: "Labour",
            description: "Make safe",
            qty: 1,
            unit: "item",
            rate: 1000,
            subtotal: 1000,
            createdBy: owner.id,
          },
        },
      },
    });
    await prisma.auditLog.create({
      data: {
        inspectionId: inspection.id,
        userId: owner.id,
        action: "REPORT_DELIVERED",
        entityType: "Report",
        entityId: report.id,
      },
    });
    Object.assign(ids, {
      owner: owner.id,
      other: other.id,
      inspection: inspection.id,
      report: report.id,
    });
  });

  afterAll(async () => {
    if (!ids.owner) return;
    const userIds = [ids.owner, ids.other];
    await prisma.invoice.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.inspection.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.estimate.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.report.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.organization.deleteMany({ where: { ownerId: ids.owner } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });

  it("the invoice route writes the tag under the job owner", async () => {
    const res = await asOwner(() =>
      generateInvoice(
        post(`/api/inspections/${ids.inspection}/generate-invoice`, `${S}-inv`),
        { params: Promise.resolve({ id: ids.inspection }) },
      ),
    );
    const json = await res.json();
    expect(res.status, JSON.stringify(json)).toBe(201);
    ids.own = json.invoiceId;
    const row = await prisma.invoice.findUnique({ where: { id: ids.own } });
    expect(row).toMatchObject({
      userId: ids.owner,
      reportId: ids.report,
      source: `inspection:${ids.inspection}`,
      totalIncGST: 110000,
      currency: "AUD",
    });
  });

  it("another account's newer paid invoice with the same tag does not unlock the close", async () => {
    await prisma.invoice.create({
      data: {
        userId: ids.other,
        reportId: ids.report,
        source: `inspection:${ids.inspection}`,
        invoiceNumber: `${S}-foreign`,
        invoiceDate: new Date(Date.now() + 86_400_000),
        dueDate: new Date(Date.now() + 86_400_000),
        status: "PAID",
        customerName: "Someone else",
        customerEmail: `${S}@other.local`,
        subtotalExGST: 909090,
        gstAmount: 90909,
        totalIncGST: 999999,
        amountDue: 0,
      },
    });

    const refused = await close(`${S}-close-1`);

    expect(refused.status, JSON.stringify(refused.json)).toBe(409);
    expect(refused.json.missing).toContain("invoice_paid");
  });

  it("the close summary quotes the owner's total, not the other account's", async () => {
    const prompt = await draftAndPrompt();

    expect(prompt).toContain("$1,100.00 AUD");
    expect(prompt).not.toContain("9,999.99");
  });

  it("the owner's invoice, once paid, closes the job", async () => {
    await prisma.invoice.update({
      where: { id: ids.own },
      data: { status: "PAID", amountPaid: 110000, amountDue: 0 },
    });

    const closed = await close(`${S}-close-2`);

    expect(closed.status, JSON.stringify(closed.json)).toBe(200);
    const job = await prisma.inspection.findUnique({
      where: { id: ids.inspection },
      select: { status: true },
    });
    expect(job?.status).toBe("CLOSED");
  });
});
