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
import { isChargeable } from "@/lib/invoices/chargeable";
import { withAppliedCredit } from "@/lib/invoices/credit-evidence";
import { recordExternalInvoicePayment } from "@/lib/invoices/external-payment";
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
vi.mock("next-auth", () => ({ getServerSession: async () => ({ user: { id: "user-1" } }) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/auth/redact-money", () => ({ assertMoneyViewer: async () => ({ ok: true }), canSeeMoney: async () => true }));
const told = vi.hoisted(() => vi.fn(async (_notice: { message: string; onceId: string }) => true));
vi.mock("@/lib/notifications", () => ({ tryCreateNotification: told }));
vi.mock("@/lib/invoices/invoice-business", () => ({
  invoiceOwnerId: async () => "user-1", worksFor: async () => true, unlinkedInvoiceOwnsAccount: async () => true,
}));
vi.mock("@/lib/auth/assert-tenancy", async (original) => ({
  ...(await original<object>()),
  resolveTotalsReach: async () => ({ ok: true, data: { userId: "user-1" } }),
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
import { GET as analytics } from "@/app/api/invoices/analytics/route";
import { processXeroWebhookBatch } from "@/lib/integrations/xero/webhook-processor";
import { closeClaimGuard } from "@/lib/progress/guards/dispute";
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
  told.mockClear();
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

/**
 * Xero's books: the payments made so far, and any credit note, in dollars.
 * `invoice` overrides fields of Xero's invoice record.
 */
function xeroHolds(
  payments: Record<string, number>,
  credited = 0,
  invoice: Record<string, unknown> = {},
) {
  const AmountPaid = Object.values(payments).reduce((sum, amount) => sum + amount, 0);
  const AmountDue = 1100 - credited - AmountPaid;
  xero[`Invoices/${XERO_INVOICE}`] = {
    Invoices: [{
      InvoiceID: XERO_INVOICE, Total: 1100, AmountPaid, AmountDue, AmountCredited: credited,
      Payments: Object.entries(payments).map(([PaymentID, Amount]) => ({ PaymentID, Amount })),
      CreditNotes: credited
        ? [{ CreditNoteID: "cn-1", CreditNoteNumber: "CN-0001", Total: 5000, AppliedAmount: credited }]
        : [],
      Prepayments: [], Overpayments: [],
      Status: AmountDue === 0 ? "PAID" : "AUTHORISED",
      ...(AmountDue === 0 ? { FullyPaidOnDate: "/Date(1764547200000+0000)/" } : {}),
      ...invoice,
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

const withReference = (id: string, Reference: string) => {
  const answer = structuredClone(xero[`Payments/${id}`]) as { Payments: Record<string, unknown>[] };
  Object.assign(answer.Payments[0], { Reference });
  return answer;
};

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

/** A payment typed in here, as the payments route writes it. */
async function handEntered(amount: number) {
  await db.invoicePayment.create({
    data: {
      id: "hand-1", amount, currency: "AUD", paymentMethod: "BANK_TRANSFER",
      paymentDate: new Date("2026-11-30"), invoiceId: "inv-1", userId: "user-1", reconciled: false,
    },
  });
}

const creditEvidence = () =>
  db.invoiceAuditLog.findMany({ where: { action: "credit_applied" }, select: { metadata: true } });

/** "Paid This Month" on the invoices page, from the real route. */
async function paidThisMonth() {
  await db.invoicePayment.updateMany({ data: { paymentDate: new Date() } });
  const res = await analytics(new NextRequest("http://localhost/api/invoices/analytics"));
  return (await res.json()).stats.paidThisMonth;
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

it("is paid in full on the day the last of the money came, in whatever order it is heard of", async () => {
  await db.invoicePayment.create({
    data: {
      id: "later", amount: 10_000, currency: "AUD", paymentMethod: "CASH",
      paymentDate: new Date("2025-12-20"), invoiceId: "inv-1", userId: "user-1", reconciled: false,
    },
  });
  await db.invoice.updateMany({ data: { amountPaid: 10_000, amountDue: 100_000, status: "PARTIALLY_PAID" } });
  await recordExternalInvoicePayment({
    invoiceId: "inv-1",
    invoiceScope: { externalInvoiceId: XERO_INVOICE, externalSyncProvider: "XERO", userId: "user-1", workspaceId: null },
    provider: "XERO",
    externalInvoiceId: XERO_INVOICE,
    invoice: { userId: "user-1", currency: "AUD" },
    payment: {
      externalPaymentId: "pay-1", amountCents: 100_000, paymentDate: new Date("2025-12-01"), reference: null, notes: "",
    },
  });
  const { status, paidDate } = await db.invoice.findUniqueOrThrow({ where: { id: "inv-1" } });
  expect({ status, paidDate }).toEqual({ status: "PAID", paidDate: new Date("2025-12-20") });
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
    await handEntered(40_000);
    xeroHolds({ "pay-1": 400 });
    xero["Payments/pay-1"] = withReference("pay-1", "DEP 77");
    await db.invoicePayment.updateMany({ data: { reference: "dep 77 " } });
    await paymentCreated("pay-1");
    expect(await books()).toMatchObject({ amountPaid: 40_000, amountDue: 70_000, rows: [["pay-1", 40_000]] });
    expect(told).not.toHaveBeenCalled();
  });

  it("asks about one of the same amount when nothing shows that it is the same one", async () => {
    await seedInvoice({ status: "PARTIALLY_PAID", amountPaid: 40_000, amountDue: 70_000 });
    await handEntered(40_000);
    xeroHolds({ "pay-1": 400 });
    expect(await paymentCreated("pay-1")).toMatchObject({ status: "COMPLETED" });
    await paymentCreated("pay-1");
    expect(await books()).toMatchObject({ amountPaid: 40_000, amountDue: 70_000, rows: [[null, 40_000]] });
    expect(told.mock.calls[0][0].message).toMatch(/Xero has a payment of \$400\.00 .*may be the same one/);
    expect(new Set(told.mock.calls.map(([notice]) => notice.onceId)).size).toBe(1);
    expect(await db.invoiceAuditLog.count({ where: { action: "payment_not_added" } })).toBe(1);
  });

  it.each([[["pay-1", "pay-2"]], [["pay-2", "pay-1"]]])(
    "a hand-entered payment takes its own Xero id and every other payment is kept whole, order %j",
    async (order) => {
      await seedInvoice({ status: "PARTIALLY_PAID", amountPaid: 40_000, amountDue: 70_000 });
      await handEntered(40_000);
      xeroHolds({ "pay-1": 400, "pay-2": 700 });
      for (const id of order) expect(await paymentCreated(id)).toMatchObject({ status: "COMPLETED" });
      expect(await books()).toMatchObject({ status: "PAID", amountPaid: 110_000, amountDue: 0 });
      const rows = (await books()).rows;
      expect(rows.reduce((sum, row) => sum + Number(row[1]), 0)).toBe(110_000);
      expect(rows).toContainEqual(["pay-2", 70_000]);
      expect(await claimStep()).toMatchObject({ passed: true });
    },
  );

  it("never records a Xero payment for less than its amount: one that cannot be matched is held", async () => {
    await seedInvoice({ status: "PARTIALLY_PAID", amountPaid: 40_000, amountDue: 70_000 });
    await handEntered(40_000);
    xeroHolds({ "pay-2": 700 });
    expect(await paymentCreated("pay-2")).toMatchObject({
      status: "COMPLETED",
    });
    expect(told.mock.calls[0][0].message).toMatch(/\$700\.00 .*doesn't fit/);
    expect(await books()).toMatchObject({ amountPaid: 40_000, amountDue: 70_000, rows: [[null, 40_000]] });
  });

  it("a cent of rounding in Xero's total still leaves a balance that adds up", async () => {
    xeroHolds({ "pay-1": 400 }, 0, { Total: 1099.99, AmountDue: 699.99 });
    await paymentCreated("pay-1");
    expect(await books()).toMatchObject({ amountPaid: 40_000, amountDue: 70_000 });
  });

  it.each([["the poll, in full", { "pay-1": 1100 }, poll], ["an event, in part", { "pay-1": 400 }, () => paymentCreated("pay-1")]])(
    "money in another currency is not recorded here: %s",
    async (_name, payments, run) => {
      xeroHolds(payments, 0, { CurrencyCode: "NZD" });
      await run();
      expect(await books()).toMatchObject({ status: "SENT", amountPaid: 0, amountDue: 110_000, rows: [] });
    },
  );
});

describe("a credit note for part of an invoice still partly owing", () => {
  const partPaid = async (fields = {}) => {
    xeroHolds({ "pay-1": 400 }, 300, fields);
    await paymentCreated("pay-1");
    return db.invoice.findUniqueOrThrow({ where: { id: "inv-1" } });
  };

  it.each([["a credit note", {}], ["a prepayment", { CreditNotes: [], Prepayments: [{ PrepaymentID: "pp-1", AppliedAmount: 300 }] }]])(
    "%s: only money counts as paid, and the rest can still be paid online",
    async (_name, fields) => {
      const invoice = await partPaid(fields);
      expect(await books()).toMatchObject({ status: "PARTIALLY_PAID", amountPaid: 40_000, amountDue: 40_000, rows: [["pay-1", 40_000]] });
      expect(isChargeable(invoice)).toBe(false);
      expect(isChargeable(await withAppliedCredit(db, invoice))).toBe(true);
      expect(isChargeable(await withAppliedCredit(db, { ...invoice, amountDue: 50_000 }))).toBe(false);
      expect(await claimStep()).toMatchObject({ passed: false });
    },
  );

  it("settles when the rest is paid in Xero", async () => {
    await partPaid();
    xeroHolds({ "pay-1": 400, "pay-2": 400 }, 300);
    await paymentCreated("pay-2");
    expect(await books()).toMatchObject({ status: "PAID", amountPaid: 80_000, amountDue: 0 });
    expect(await claimStep()).toMatchObject({ passed: true });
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

  it("does not settle while Xero shows less than half a cent owing", async () => {
    xeroHolds({ "pay-1": 1100 }, 0, { AmountDue: 0.004 });
    await poll();
    expect(await invoicePaid()).toMatchObject({ status: "FAILED" });
    expect(await books()).toMatchObject({ status: "SENT", amountPaid: 0, rows: [] });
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

describe("a Xero credit note settles an invoice only on Xero's own record", () => {
  const CREDITED = { status: "PAID", amountPaid: 0, amountDue: 0, rows: [] };
  const UNTOUCHED = { status: "SENT", amountPaid: 0, amountDue: 110_000, rows: [] };

  it.each([["the backstop poll", poll], ["the invoice-paid event", invoicePaid]])(
    "%s: no payment row, credit kept as evidence, and Record payment passes",
    async (_name, run) => {
      xeroHolds({}, 1100);
      expect(await claimStep()).toMatchObject({ passed: false });
      await run();
      expect(await books()).toEqual(CREDITED);
      expect(await creditEvidence()).toEqual([
        {
          metadata: expect.objectContaining({
            provider: "XERO", externalInvoiceId: XERO_INVOICE,
            creditCents: 110_000, paidCents: 0, totalCents: 110_000,
            otherCents: 0, creditNotes: [{ id: "cn-1", number: "CN-0001", cents: 110_000 }],
          }),
        },
      ]);
      expect(await db.invoiceAuditLog.count({ where: { action: "payment_received" } })).toBe(0);
      expect(await claimStep()).toMatchObject({
        passed: true, snapshot: { invoicesWithPayment: 0, invoicesSettledByCredit: ["inv-1"] },
      });
      expect(await closeClaimGuard(db as never, { reportId: "report-1" } as never)).toMatchObject({ passed: true });
      await run();
      expect(await creditEvidence()).toHaveLength(1);
    },
  );

  it("counts only the money as money received", async () => {
    xeroHolds({}, 1100);
    await poll();
    expect(await paidThisMonth()).toBe(0);
    await db.$executeRawUnsafe('DELETE FROM "InvoiceAuditLog"');
    await seedInvoice();
    xeroHolds({ "pay-1": 800 }, 300);
    await poll();
    expect(await paidThisMonth()).toBe(80_000);
  });

  it.each([["the poll", poll], ["the payment-created event", () => paymentCreated("pay-1")]])(
    "part paid, part credited, by %s: the row holds the money and the evidence holds the credit",
    async (_name, run) => {
      xeroHolds({ "pay-1": 800 }, 300);
      await run();
      expect(await books()).toMatchObject({ status: "PAID", amountPaid: 80_000, amountDue: 0 });
      expect((await books()).rows.map((row) => row[1])).toEqual([80_000]);
      expect((await creditEvidence())[0].metadata).toMatchObject({ creditCents: 30_000, paidCents: 80_000 });
      expect(await claimStep()).toMatchObject({ passed: true });
    },
  );

  it.each([
    ["the record names no credit note", { CreditNotes: [] }],
    ["the credit note list is absent", { CreditNotes: undefined }],
    ["the credited total is absent", { AmountCredited: undefined }],
    ["the note was applied for less than the total", { CreditNotes: [{ CreditNoteID: "cn-1", AppliedAmount: 1000 }] }],
    ["the note gives no applied amount, only its own total", { CreditNotes: [{ CreditNoteID: "cn-1", Total: 1100 }] }],
    ["the answer is for another invoice", { InvoiceID: "xero-inv-2" }],
    ["payments plus credit do not reach the total here",
      { AmountCredited: 1000, CreditNotes: [{ CreditNoteID: "cn-1", AppliedAmount: 1000 }] }],
  ])("changes nothing when %s", async (_name, fields) => {
    xeroHolds({}, 1100, fields);
    await poll();
    expect(await books()).toEqual(UNTOUCHED);
    expect(await invoicePaid()).toMatchObject({ status: "FAILED" });
    expect(await books()).toEqual(UNTOUCHED);
    expect(await creditEvidence()).toEqual([]);
    expect(await claimStep()).toMatchObject({ passed: false });
  });

  it("changes nothing when Xero cannot be read", async () => {
    expect(await invoicePaid()).toMatchObject({ status: "FAILED" });
    await poll();
    expect(await books()).toEqual(UNTOUCHED);
    expect(await claimStep()).toMatchObject({ passed: false });
  });

  it("does not settle when our recorded money plus the credit is more than the total", async () => {
    await seedInvoice({ status: "PARTIALLY_PAID", amountPaid: 60_000, amountDue: 50_000 });
    await handEntered(60_000);
    xeroHolds({ "pay-2": 500 }, 600);
    await poll();
    expect(await books()).toMatchObject({ status: "PARTIALLY_PAID", amountPaid: 60_000, amountDue: 50_000 });
    expect(await creditEvidence()).toEqual([]);
  });

  it("an overpayment applied in Xero is money, not a credit note: settled as before, no credit evidence", async () => {
    xeroHolds({}, 1100, { CreditNotes: [], Overpayments: [{ OverpaymentID: "op-1", AppliedAmount: 1100 }] });
    await poll();
    expect(await books()).toEqual(CREDITED);
    expect(await creditEvidence()).toEqual([]);
    expect(await claimStep()).toMatchObject({ passed: false });
  });

  it("a voided Xero invoice owes nothing but was not settled", async () => {
    xeroHolds({}, 0, { Status: "VOIDED", AmountDue: 0 });
    await poll();
    expect(await books()).toEqual(UNTOUCHED);
  });

  it("credit evidence beside money received does not stand in for the missing payment row", async () => {
    await seedInvoice({ status: "PAID", amountDue: 0 });
    await db.invoiceAuditLog.create({
      data: {
        id: "beside", invoiceId: "inv-1", action: "credit_applied", description: "beside",
        metadata: { creditCents: 110_000, paidCents: 1, totalCents: 110_000 },
      },
    });
    expect(await claimStep()).toMatchObject({ passed: false });
  });

  it("credit evidence for less than the total does not pass the claim step", async () => {
    await seedInvoice({ status: "PAID", amountDue: 0 });
    await db.invoiceAuditLog.create({
      data: {
        id: "short", invoiceId: "inv-1", action: "credit_applied", description: "short",
        metadata: { creditCents: 100_000, paidCents: 0, totalCents: 110_000 },
      },
    });
    expect(await claimStep()).toMatchObject({
      passed: false, reason: expect.stringContaining("No InvoicePayment row"),
    });
  });
});

describe("Xero's record, not one running total, decides what is written", () => {
  it("writes the row for money an older version counted without one", async () => {
    await seedInvoice({ status: "PARTIALLY_PAID", amountPaid: 40_000, amountDue: 70_000 });
    xeroHolds({ "pay-1": 400 }, 700);
    await poll();
    expect(await books()).toEqual({
      status: "PAID", amountPaid: 40_000, amountDue: 0, rows: [[`invoice-paid:${XERO_INVOICE}`, 40_000]],
    });
    expect(await claimStep()).toMatchObject({ passed: true });
  });

  it("reads Xero again when its answer is older than a payment already recorded", async () => {
    // pay-2 was recorded by another run while pay-1's first answer was in flight.
    xeroHolds({ "pay-2": 200 });
    await paymentCreated("pay-2");
    xeroHolds({ "pay-1": 400 });
    const older = xero[`Invoices/${XERO_INVOICE}`];
    xeroHolds({ "pay-1": 400, "pay-2": 200 });
    const current = xero[`Invoices/${XERO_INVOICE}`];
    const answers = [older, current];
    vi.stubGlobal("fetch", async (url: string) => {
      const path = String(url).split("/api.xro/2.0/")[1];
      const body = path.startsWith("Invoices/") ? answers.shift() ?? current : xero[path];
      return new Response(JSON.stringify(body), { status: 200 });
    });
    await paymentCreated("pay-1");
    expect(await books()).toEqual({
      status: "PARTIALLY_PAID", amountPaid: 60_000, amountDue: 50_000,
      rows: [["pay-2", 20_000], ["pay-1", 40_000]],
    });
  });

  it("dates the invoice by the day Xero says it was settled, not by the last event read", async () => {
    xeroHolds({ "pay-1": 1100 }, 0, { FullyPaidOnDate: "/Date(1764633600000+0000)/" });
    await paymentCreated("pay-1");
    const { paidDate } = await db.invoice.findUniqueOrThrow({ where: { id: "inv-1" } });
    expect(paidDate).toEqual(new Date("2025-12-02T00:00:00.000Z"));
    expect((await db.invoicePayment.findFirstOrThrow({})).paymentDate).toEqual(new Date("2025-12-01T00:00:00.000Z"));
  });
});

describe("money in Xero that the invoice can't take", () => {
  it.each(["CANCELLED", "WRITTEN_OFF", "REFUNDED", "DRAFT"] as const)(
    "leaves one that is %s as it is, and tells the business",
    async (status) => {
      await seedInvoice({ status });
      xeroHolds({ "pay-1": 1100 });
      await paymentCreated("pay-1");
      await invoicePaid();
      expect(await books()).toEqual({ status, amountPaid: 0, amountDue: 110_000, rows: [] });
      expect(told.mock.calls[0][0].message).toContain(status.replace("_", " ").toLowerCase());
    },
  );

  it("says so when more comes for a paid one, and not when the poll counted it already", async () => {
    await seedInvoice({ status: "PAID", amountPaid: 110_000, amountDue: 0 });
    await handEntered(110_000);
    xeroHolds({ "pay-1": 1100, "pay-2": 50 }, 0, { AmountDue: 0 });
    await paymentCreated("pay-2");
    expect(await books()).toMatchObject({ status: "PAID", amountPaid: 110_000, rows: [[null, 110_000]] });
    expect(told.mock.calls[0][0].message).toMatch(/\$50\.00 .*already paid/);
    expect(await paymentCreated("pay-1")).toMatchObject({ status: "COMPLETED" });
    expect(await books()).toMatchObject({ amountPaid: 110_000, rows: [["pay-1", 110_000]] });
  });

  it("doesn't record more than the invoice", async () => {
    xeroHolds({ "pay-1": 1400 }, 0, { Total: 1400, AmountDue: 0 });
    await paymentCreated("pay-1");
    expect(await books()).toMatchObject({ status: "SENT", amountPaid: 0, rows: [] });
    expect(told.mock.calls[0][0].message).toMatch(/more than is owing/);
  });
});

describe("a payment changed in Xero after it was recorded", () => {
  beforeEach(async () => {
    xeroHolds({ "pay-1": 400 });
    await paymentCreated("pay-1");
  });
  const updated = () => webhook("payment.updated", "PAYMENT", "pay-1");
  const change = (fields: Record<string, unknown>) => {
    Object.assign((xero["Payments/pay-1"] as { Payments: object[] }).Payments[0], fields);
  };

  it.each([
    ["removed", { Status: "DELETED" }, /\$400\.00 .*was removed in Xero/],
    ["corrected", { Amount: 900 }, /\$400\.00 .*is now \$900\.00 in Xero/],
  ])("tells the business when it was %s, and changes nothing here", async (_name, fields, message) => {
    change(fields);
    expect(await updated()).toMatchObject({ status: "COMPLETED" });
    expect(told.mock.calls[0][0].message).toMatch(message);
    expect(await books()).toMatchObject({ amountPaid: 40_000, rows: [["pay-1", 40_000]] });
  });

  it("says nothing when it is as it was", async () => {
    await updated();
    expect(told).not.toHaveBeenCalled();
  });

  it("says so when another payment shows that it is gone", async () => {
    xeroHolds({ "pay-2": 300 });
    expect(await paymentCreated("pay-2")).toMatchObject({ status: "COMPLETED" });
    expect(told.mock.calls[0][0].message).toMatch(/was removed in Xero/);
  });
});

describe("which invoice a payment is for", () => {
  it("finds one that was linked to another system since", async () => {
    await seedInvoice({ externalInvoiceId: "9", externalSyncProvider: "MYOB" });
    await db.invoiceAuditLog.create({
      data: {
        id: "sync-1", invoiceId: "inv-1", action: "sync_completed", description: "",
        metadata: { provider: "xero", externalInvoiceId: XERO_INVOICE },
      },
    });
    xeroHolds({ "pay-1": 400 });
    await paymentCreated("pay-1");
    expect(await books()).toMatchObject({ status: "PARTIALLY_PAID", amountPaid: 40_000 });
  });

  it("not one that another business linked", async () => {
    await seedInvoice({ externalInvoiceId: null, userId: "user-2" });
    await db.invoiceAuditLog.create({
      data: {
        id: "sync-1", invoiceId: "inv-1", action: "sync_completed", description: "",
        metadata: { provider: "xero", externalInvoiceId: XERO_INVOICE },
      },
    });
    xeroHolds({ "pay-1": 400 });
    await paymentCreated("pay-1");
    expect(await books()).toMatchObject({ amountPaid: 0, rows: [] });
  });

  it("waits while an invoice is being sent, and stops waiting for one that was given up", async () => {
    await seedInvoice({ externalInvoiceId: null, externalSyncStatus: "PENDING" });
    xeroHolds({ "pay-1": 400 });
    expect(await paymentCreated("pay-1")).toMatchObject({ status: "PENDING" });
    await db.invoice.updateMany({ data: { externalInvoiceId: XERO_INVOICE, externalSyncStatus: "SYNCED" } });
    await processXeroWebhookBatch();
    expect(await books()).toMatchObject({ amountPaid: 40_000 });

    await seedInvoice({ externalInvoiceId: null, externalSyncStatus: "PENDING" });
    await db.$executeRawUnsafe(`UPDATE "Invoice" SET "updatedAt" = '2026-01-01'`);
    expect(await paymentCreated("pay-1")).toMatchObject({ status: "COMPLETED" });
  });
});

it("the poll looks at one the customer has opened", async () => {
  await seedInvoice({ status: "VIEWED" });
  xeroHolds({ "pay-1": 1100 });
  await poll();
  expect(await books()).toMatchObject({ status: "PAID", amountPaid: 110_000 });
});
