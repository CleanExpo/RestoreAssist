/**
 * RA-8807: an invoice settled in Xero leaves one InvoicePayment row, so the
 * claim step "Record payment" passes.
 *
 * Runs the real webhook batch, the real cron route and the real
 * recordPaymentGuard over real Postgres (PGlite, in process, as in
 * lib/leads/__tests__/helpers/lead-db.ts). Only Xero's HTTP answers,
 * credentials and the cron wrapper are stand-ins. Tables are built from the
 * generated datamodel, so a column cannot carry a name production lacks.
 */
import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import * as PrismaPackage from "@prisma/client";
import { Prisma, PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { NextRequest } from "next/server";
import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const holder = vi.hoisted(() => ({ client: null as unknown }));
const expire = vi.hoisted(() => vi.fn(async () => ({})));
vi.mock("@/lib/stripe", () => ({
  stripe: { checkout: { sessions: { expire, retrieve: vi.fn() } } },
}));
vi.mock("@/lib/prisma", () => ({
  get prisma() {
    return holder.client;
  },
}));
vi.mock("@/lib/services/xero/credentials", () => ({
  getValidXeroAccessToken: async () => ({ ok: true, data: "fixture" }),
}));
vi.mock("@/lib/integrations/subscription-guard", () => ({
  OWNER_NO_INTEGRATION_ACCESS_MESSAGE: "",
  ownerMayDispatchIntegrationWork: async () => true,
}));
vi.mock("@/lib/integrations/sync-queue", () => ({ queueInvoiceSync: vi.fn() }));
vi.mock("@/lib/jobs/webhook-reclaim", () => ({
  reclaimStaleWebhookEvents: async () => undefined,
  WebhookReclaimError: class extends Error {},
}));
vi.mock("@/lib/cron/auth", () => ({ verifyCronAuth: () => null }));
vi.mock("@/lib/cron/cron-slots", () => ({ gateScheduledCall: async () => null }));
vi.mock("@/lib/cron/runner", () => ({
  runCronJob: async (_name: string, job: () => Promise<unknown>) => job(),
}));

import { GET } from "@/app/api/cron/sync-xero-payments/route";
import { processXeroWebhookBatch } from "@/lib/integrations/xero/webhook-processor";
import { recordPaymentGuard } from "@/lib/progress/guards/invoice";

const SQL_TYPES: Record<string, string> = {
  String: "text",
  Int: "integer",
  Float: "double precision",
  Boolean: "boolean",
  DateTime: "timestamp(3)",
  Json: "jsonb",
};
const MODELS = ["Invoice", "InvoicePayment", "InvoiceAuditLog", "WebhookEvent", "Integration", "Workspace"];

function schemaSql(): string {
  const enums = new Set<string>();
  const tables = MODELS.map((name) => {
    const model = Prisma.dmmf.datamodel.models.find((m) => m.name === name);
    if (!model) throw new Error(`no model ${name}`);
    const columns = model.fields
      .filter((field) => field.kind !== "object")
      .map((field) => {
        if (field.kind === "enum") enums.add(field.type);
        const type = field.kind === "enum" ? `"${field.type}"` : SQL_TYPES[field.type];
        if (!type) throw new Error(`no SQL type for ${name}.${field.name}`);
        const key = field.name === "id" ? " PRIMARY KEY" : "";
        const now = field.name === "createdAt" ? " DEFAULT CURRENT_TIMESTAMP" : "";
        return `"${field.dbName ?? field.name}" ${type}${field.isList ? "[]" : ""}${key}${now}`;
      });
    return `CREATE TABLE "${model.dbName ?? name}" (${columns.join(", ")});`;
  });
  const types = [...enums].map((name) => {
    const values = Object.values(
      (PrismaPackage as unknown as Record<string, Record<string, string>>)[name],
    );
    return `CREATE TYPE "${name}" AS ENUM (${values.map((v) => `'${v}'`).join(", ")});`;
  });
  return [...types, ...tables].join("\n");
}

const XERO_INVOICE = "xero-inv-1";
let engine: PGlite;
let server: PGLiteSocketServer;
let pool: Pool;
let db: PrismaClient;
/** What Xero would answer now, by path. */
let xero: Record<string, unknown>;
let eventNumber = 0;

beforeAll(async () => {
  engine = new PGlite();
  await engine.exec(schemaSql());
  server = new PGLiteSocketServer({ db: engine, port: 0, host: "127.0.0.1" });
  await server.start();
  const [host, port] = server.getServerConn().split(":");
  pool = new Pool({ host, port: Number(port), user: "postgres", database: "postgres", max: 1 });
  db = new PrismaClient({ adapter: new PrismaPg(pool) });
  holder.client = db;
}, 60_000);

afterAll(async () => {
  await db.$disconnect();
  await pool.end().catch(() => undefined);
  await server.stop();
  await engine.close();
});

beforeEach(async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  for (const table of MODELS) await db.$executeRawUnsafe(`DELETE FROM "${table}"`);
  xero = {};
  expire.mockClear();
  vi.stubGlobal("fetch", async (url: string) => {
    const path = String(url).split("/api.xro/2.0/")[1];
    const body = xero[path];
    return body
      ? new Response(JSON.stringify(body), { status: 200 })
      : new Response("{}", { status: 500 });
  });
  await db.integration.create({
    data: {
      id: "integ-1", name: "Xero", provider: "XERO", status: "CONNECTED",
      tenantId: "tenant-1", accessToken: "fixture", userId: "user-1",
    },
  });
  await seedInvoice();
});

async function seedInvoice(fields: Partial<Prisma.InvoiceUncheckedCreateInput> = {}) {
  await db.invoice.deleteMany({});
  await db.invoice.create({
    data: {
      id: "inv-1", invoiceNumber: "RA-1", status: "SENT", reportId: "report-1",
      dueDate: new Date("2026-12-31"), customerName: "Fixture", customerEmail: "c@test.local",
      subtotalExGST: 100_000, gstAmount: 10_000, totalIncGST: 110_000,
      amountPaid: 0, amountDue: 110_000, userId: "user-1",
      externalInvoiceId: XERO_INVOICE, externalSyncProvider: "XERO",
      ...fields,
    },
  });
}

async function webhook(eventType: string, resourceType: string, resourceId: string) {
  eventNumber += 1;
  const id = `event-${eventNumber}`;
  await db.webhookEvent.create({
    data: {
      id, provider: "XERO", integrationId: "integ-1", eventType, status: "PENDING",
      payload: { tenantId: "tenant-1", resourceType, resourceId, eventDateUtc: "2026-12-01T00:00:00.000" },
    },
  });
  await processXeroWebhookBatch();
  return db.webhookEvent.findUniqueOrThrow({
    where: { id },
    select: { status: true, errorMessage: true },
  });
}
const invoicePaid = () => webhook("invoice.paid", "INVOICE", XERO_INVOICE);
const paymentCreated = (id: string) => webhook("payment.created", "PAYMENT", id);
const poll = () => GET(new NextRequest("http://localhost/api/cron/sync-xero-payments"));

/** Xero's books: the payments made so far, and any credit note, in dollars. */
function xeroHolds(payments: Record<string, number>, credited = 0) {
  const AmountPaid = Object.values(payments).reduce((sum, amount) => sum + amount, 0);
  const AmountDue = 1100 - credited - AmountPaid;
  xero[`Invoices/${XERO_INVOICE}`] = {
    Invoices: [{
      InvoiceID: XERO_INVOICE, AmountPaid, AmountDue,
      Status: AmountDue === 0 ? "PAID" : "AUTHORISED",
      ...(AmountDue === 0 ? { FullyPaidOnDate: "/Date(1764547200000+0000)/" } : {}),
    }],
  };
  for (const [id, Amount] of Object.entries(payments)) {
    // The harder case: the invoice inside the payment carries no balance.
    xero[`Payments/${id}`] = {
      Payments: [{
        PaymentID: id, Amount, Status: "AUTHORISED",
        Date: "/Date(1764547200000+0000)/", Invoice: { InvoiceID: XERO_INVOICE },
      }],
    };
  }
}

async function books() {
  const invoice = await db.invoice.findUniqueOrThrow({
    where: { id: "inv-1" },
    select: { status: true, amountPaid: true, amountDue: true },
  });
  const rows = await db.invoicePayment.findMany({
    orderBy: { amount: "asc" },
    select: { externalPaymentId: true, amount: true },
  });
  return { ...invoice, rows: rows.map((row) => [row.externalPaymentId, row.amount]) };
}

async function claimStep() {
  return recordPaymentGuard(db as never, { reportId: "report-1" } as never);
}

describe("each Xero path records the payment it settles", () => {
  const KEYED_BY_INVOICE = `invoice-paid:${XERO_INVOICE}`;
  it.each([
    ["the invoice-paid event", invoicePaid, KEYED_BY_INVOICE],
    ["the payment-created event", () => paymentCreated("pay-1"), "pay-1"],
    ["the backstop poll", poll, KEYED_BY_INVOICE],
  ])("%s: one row, the claim step passes, and a second run changes nothing", async (_name, run, key) => {
    xeroHolds({ "pay-1": 1100 });
    expect(await claimStep()).toMatchObject({ passed: false });

    await run();
    const settled = { status: "PAID", amountPaid: 110_000, amountDue: 0, rows: [[key, 110_000]] };
    expect(await books()).toEqual(settled);
    expect(await claimStep()).toMatchObject({ passed: true });

    await run();
    expect(await books()).toEqual(settled);
  });

  it("writes the row as an external, reconciled payment dated by Xero", async () => {
    xeroHolds({ "pay-1": 1100 });
    await paymentCreated("pay-1");
    expect(await db.invoicePayment.findFirstOrThrow({})).toMatchObject({
      paymentMethod: "EXTERNAL", externalProvider: "XERO", reconciled: true,
      invoiceId: "inv-1", userId: "user-1", currency: "AUD",
      paymentDate: new Date("2025-12-01T00:00:00.000Z"),
    });
    expect(await db.invoiceAuditLog.count({ where: { action: "payment_received" } })).toBe(1);
  });
});

describe("an online payment page opened for the old balance", () => {
  // The owner closes it, so no caller has to remember to (main's #2902 rule).
  it.each([
    ["the invoice-paid event", { "pay-1": 1100 }, invoicePaid],
    ["the payment-created event, part paid", { "pay-1": 400 }, () => paymentCreated("pay-1")],
    ["the backstop poll", { "pay-1": 1100 }, poll],
  ])("is closed by %s", async (_name, payments, run) => {
    await db.invoiceAuditLog.create({
      data: {
        id: "audit-page", invoiceId: "inv-1", action: "checkout_created", description: "opened",
        metadata: { sessionId: "cs_old", connectedAccountId: "acct_firm", amount: 110_000 },
      },
    });
    xeroHolds(payments);
    await run();
    expect(expire).toHaveBeenCalledWith("cs_old", {}, expect.objectContaining({ stripeAccount: "acct_firm" }));
  });
});

describe("partial payments", () => {
  it("writes a row for the part paid and leaves the invoice not settled", async () => {
    xeroHolds({ "pay-1": 400 });
    await paymentCreated("pay-1");
    const partPaid = {
      status: "PARTIALLY_PAID", amountPaid: 40_000, amountDue: 70_000, rows: [["pay-1", 40_000]],
    };
    expect(await books()).toEqual(partPaid);
    expect(await claimStep()).toMatchObject({ passed: false });

    await paymentCreated("pay-1");
    expect(await books()).toEqual(partPaid);
  });

  it("records both payments when both were made before either event was read", async () => {
    xeroHolds({ "pay-1": 400, "pay-2": 700 });
    await paymentCreated("pay-1");
    expect(await books()).toMatchObject({ status: "PARTIALLY_PAID", amountDue: 70_000 });
    await paymentCreated("pay-2");
    expect(await books()).toEqual({
      status: "PAID", amountPaid: 110_000, amountDue: 0,
      rows: [["pay-1", 40_000], ["pay-2", 70_000]],
    });
  });

  it("the poll records only the part no event recorded, and a late event adds nothing", async () => {
    xeroHolds({ "pay-1": 400, "pay-2": 700 });
    await paymentCreated("pay-1");
    await poll();
    const settled = {
      status: "PAID", amountPaid: 110_000, amountDue: 0,
      rows: [["pay-1", 40_000], [`invoice-paid:${XERO_INVOICE}`, 70_000]],
    };
    expect(await books()).toEqual(settled);
    await paymentCreated("pay-2");
    expect(await books()).toEqual(settled);
  });

  it("does not count money twice when it was already entered here by hand", async () => {
    await seedInvoice({ status: "PARTIALLY_PAID", amountPaid: 40_000, amountDue: 70_000 });
    xeroHolds({ "pay-1": 400 });
    await paymentCreated("pay-1");
    expect(await books()).toMatchObject({ amountPaid: 40_000, amountDue: 70_000, rows: [] });
  });
});

describe("what Xero says is what is recorded", () => {
  it("records the amount paid, not the total, when a credit note covered the rest", async () => {
    xeroHolds({ "pay-1": 800 }, 300);
    await poll();
    expect(await books()).toMatchObject({
      status: "PAID", amountPaid: 80_000, rows: [[`invoice-paid:${XERO_INVOICE}`, 80_000]],
    });
  });

  it("writes no payment when a credit note cleared the whole invoice", async () => {
    xeroHolds({}, 1100);
    await poll();
    expect(await books()).toEqual({ status: "PAID", amountPaid: 0, amountDue: 0, rows: [] });
  });

  it("fails the event, and settles nothing, when Xero gives no balance", async () => {
    xeroHolds({ "pay-1": 400 });
    xero[`Invoices/${XERO_INVOICE}`] = { Invoices: [{ InvoiceID: XERO_INVOICE }] };
    expect(await paymentCreated("pay-1")).toMatchObject({
      status: "FAILED", errorMessage: expect.stringContaining("no balance"),
    });
    expect(await books()).toMatchObject({ status: "SENT", amountPaid: 0, rows: [] });
  });

  it("ignores a payment deleted in Xero before its event was read", async () => {
    xeroHolds({ "pay-1": 400 });
    (xero["Payments/pay-1"] as { Payments: { Status: string }[] }).Payments[0].Status = "DELETED";
    expect(await paymentCreated("pay-1")).toMatchObject({ status: "COMPLETED" });
    expect(await books()).toMatchObject({ status: "SENT", rows: [] });
  });
});
