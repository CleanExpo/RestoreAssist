/**
 * An invoice or a payment is saved once and saved whole, against a real
 * database, however often it is sent. Mocks cannot show this.
 *
 * Runs only when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("next-auth", () => ({
  getServerSession: async () => ({ user: { id: ids.user } }),
}));
vi.mock("next-auth/next", () => ({
  getServerSession: async () => ({ user: { id: ids.user } }),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/entitlements", () => ({
  requireAddon: async () => ({ allowed: true }),
}));
const server = vi.hoisted(() => ({ stopsAfterSaving: false }));
vi.mock("@/lib/idempotency", async (original) => {
  const real = await original<typeof import("@/lib/idempotency")>();
  return {
    ...real,
    withIdempotency: ((request, scope, handler, options) =>
      real.withIdempotency(
        request,
        scope,
        async (rawBody) => {
          const answer = await handler(rawBody);
          if (server.stopsAfterSaving) throw new Error("the server stopped");
          return answer;
        },
        options,
      )) as typeof real.withIdempotency,
  };
});
const closeStaleCheckouts = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@/lib/invoices/checkout-session", () => ({ closeStaleCheckouts }));

import { prisma } from "@/lib/prisma";
import { POST as createInvoice } from "../invoices/route";
import { GET as paymentAttempt, POST as recordPayment } from "../invoices/[id]/payments/route";

const S = `once-${Date.now().toString(36)}`;
const ids = vi.hoisted(() => ({ user: "", org: "" }));

const post = (path: string, body: unknown, key?: string) =>
  new NextRequest(`http://localhost${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(key ? { "Idempotency-Key": key } : {}),
    },
    body: JSON.stringify(body),
  });

describe.skipIf(!process.env.DATABASE_URL)("saved once and saved whole", () => {
  beforeAll(async () => {
    const user = await prisma.user.create({
      data: { email: `${S}@test.local`, role: "ADMIN", subscriptionStatus: "ACTIVE" },
    });
    ids.user = user.id;
    // An invoice needs to know which country's GST applies.
    const org = await prisma.organization.create({
      data: { name: S, ownerId: user.id, country: "AU" },
    });
    ids.org = org.id;
    await prisma.user.update({ where: { id: user.id }, data: { organizationId: org.id } });
  });

  afterAll(async () => {
    if (!ids.user) return;
    await prisma.idempotencyRecord.deleteMany({ where: { scope: ids.user } });
    await prisma.invoicePaymentAllocation.deleteMany({
      where: { payment: { userId: ids.user } },
    });
    await prisma.invoicePayment.deleteMany({ where: { userId: ids.user } });
    await prisma.invoice.deleteMany({ where: { userId: ids.user } });
    await prisma.invoiceSequence.deleteMany({ where: { userId: ids.user } });
    await prisma.user.update({ where: { id: ids.user }, data: { organizationId: null } });
    await prisma.organization.deleteMany({ where: { ownerId: ids.user } });
    await prisma.user.delete({ where: { id: ids.user } });
  });

  it("makes one invoice when the same one is sent again after a lost answer", async () => {
    const send = (over: object = {}) =>
      createInvoice(
        post(
          "/api/invoices",
          {
            customerName: "Mock",
            customerEmail: "mock@example.test",
            invoiceDate: "2026-12-01",
            dueDate: "2026-12-31",
            lineItems: [{ description: "Drying", quantity: 1, unitPrice: 10_000, gstRate: 10 }],
            ...over,
          },
          `${S}-new-invoice`,
        ),
      );
    const first = await send();
    expect(first.status).toBe(201);
    // Saved with the invoice, not afterwards, so nothing is left to be lost.
    expect(first.headers.get("X-RestoreAssist-Idempotency-Completed-In-Transaction")).toBe("true");
    const again = await send();
    expect(again.status).toBe(201);
    expect((await again.json()).invoice.id).toBe((await first.json()).invoice.id);
    expect((await send({ customerName: "Other" })).status).toBe(409);
    expect(await prisma.invoice.count({ where: { userId: ids.user, customerName: "Mock" } })).toBe(1);
  });

  it("records a part payment once when the same one is sent again", async () => {
    const invoice = await prisma.invoice.create({
      data: {
        userId: ids.user,
        invoiceNumber: S,
        status: "SENT",
        customerName: "Mock Customer",
        customerEmail: "mock@example.com",
        invoiceDate: new Date(),
        dueDate: new Date(),
        subtotalExGST: 10_000,
        gstAmount: 1_000,
        totalIncGST: 11_000,
        amountDue: 11_000,
      },
    });
    const send = () =>
      recordPayment(
        post(
          `/api/invoices/${invoice.id}/payments`,
          { amount: 3_000, paymentMethod: "CASH", expectedAmountDue: 11_000 },
          `${S}-pay`,
        ),
        { params: Promise.resolve({ id: invoice.id }) },
      );
    const first = await send();
    expect(first.status).toBe(201);
    const second = await send();
    expect(second.status).toBe(201);
    expect((await second.json()).payment.id).toBe((await first.json()).payment.id);
    expect(closeStaleCheckouts).toHaveBeenCalledTimes(2);

    const after = await prisma.invoice.findUniqueOrThrow({
      where: { id: invoice.id },
      include: { payments: true },
    });
    expect(after.payments).toHaveLength(1);
    expect(after.amountDue).toBe(8_000);
  });

  it("gives a payment's kept answer only to someone who can open the invoice now", async () => {
    const invoice = await prisma.invoice.create({
      data: {
        userId: ids.user,
        invoiceNumber: `${S}-moved`,
        status: "SENT",
        customerName: "Mock",
        customerEmail: "mock@example.test",
        dueDate: new Date("2026-12-31"),
        subtotalExGST: 10_000,
        gstAmount: 1_000,
        totalIncGST: 11_000,
        amountDue: 11_000,
      },
    });
    const send = () =>
      recordPayment(
        post(`/api/invoices/${invoice.id}/payments`, { amount: 3_000, paymentMethod: "CASH", expectedAmountDue: 11_000 }, `${S}-moved-pay`),
        { params: Promise.resolve({ id: invoice.id }) },
      );
    closeStaleCheckouts.mockClear();
    expect((await send()).status).toBe(201);
    expect(closeStaleCheckouts).toHaveBeenCalledTimes(1);
    const other = await prisma.user.create({ data: { email: `${S}-other@test.local` } });
    try {
      await prisma.invoice.update({ where: { id: invoice.id }, data: { userId: other.id } });
      const refused = await send();
      expect(refused.status).toBe(404);
      expect(await refused.json()).not.toHaveProperty("payment");
      expect(closeStaleCheckouts).toHaveBeenCalledTimes(1);
    } finally {
      await prisma.invoice.update({ where: { id: invoice.id }, data: { userId: ids.user } });
      await prisma.user.delete({ where: { id: other.id } });
    }
  });

  it("gives no kept answer for an invoice made before its maker joined another business", async () => {
    const invoice = await prisma.invoice.create({
      data: {
        userId: ids.user,
        invoiceNumber: `${S}-joined`,
        status: "SENT",
        customerName: "Mock",
        customerEmail: "mock@example.test",
        dueDate: new Date("2026-12-31"),
        subtotalExGST: 10_000,
        gstAmount: 1_000,
        totalIncGST: 11_000,
        amountDue: 11_000,
      },
    });
    const send = () =>
      recordPayment(
        post(`/api/invoices/${invoice.id}/payments`, { amount: 3_000, paymentMethod: "CASH", expectedAmountDue: 11_000 }, `${S}-joined-pay`),
        { params: Promise.resolve({ id: invoice.id }) },
      );
    closeStaleCheckouts.mockClear();
    expect((await send()).status).toBe(201);
    expect((await send()).status).toBe(201);
    expect(closeStaleCheckouts).toHaveBeenCalledTimes(2);
    const owner = await prisma.user.create({ data: { email: `${S}-owner@test.local` } });
    const business = await prisma.organization.create({ data: { name: S, ownerId: owner.id } });
    try {
      await prisma.user.update({ where: { id: ids.user }, data: { role: "MANAGER", organizationId: business.id } });
      const refused = await send();
      expect(refused.status).not.toBe(201);
      expect(await refused.json()).not.toHaveProperty("payment");
      expect(closeStaleCheckouts).toHaveBeenCalledTimes(2);
    } finally {
      await prisma.user.update({ where: { id: ids.user }, data: { role: "ADMIN", organizationId: ids.org } });
      await prisma.organization.delete({ where: { id: business.id } });
      await prisma.user.delete({ where: { id: owner.id } });
    }
  });

  it("records a payment once when its answer is too long to keep whole", async () => {
    const invoice = await prisma.invoice.create({
      data: {
        invoiceNumber: `${S}-long`,
        userId: ids.user,
        status: "SENT",
        customerName: "Mock",
        customerEmail: "mock@example.test",
        dueDate: new Date("2026-12-31"),
        subtotalExGST: 10_000,
        gstAmount: 1_000,
        totalIncGST: 11_000,
        amountDue: 11_000,
      },
    });
    const send = () =>
      recordPayment(
        post(
          `/api/invoices/${invoice.id}/payments`,
          { amount: 3_000, paymentMethod: "CASH", expectedAmountDue: 11_000, notes: "x".repeat(500_001) },
          `${S}-long-pay`,
        ),
        { params: Promise.resolve({ id: invoice.id }) },
      );
    const first = await send();
    const second = await send();
    expect([first.status, second.status]).toEqual([201, 201]);
    const again = await second.json();
    expect(again.payment.id).toBe((await first.json()).payment.id);
    expect(again.invoice).toMatchObject({ amountPaid: 3_000, amountDue: 8_000 });
    expect(await prisma.invoicePayment.count({ where: { invoiceId: invoice.id } })).toBe(1);
  });

  it("records one of two payments sent together from the same balance under different keys", async () => {
    // Two tabs in a browser that cannot take turns each choose their own key.
    const invoice = await prisma.invoice.create({
      data: {
        invoiceNumber: `${S}-tabs`,
        userId: ids.user,
        status: "SENT",
        customerName: "Mock",
        customerEmail: "mock@example.test",
        dueDate: new Date("2026-12-31"),
        subtotalExGST: 10_000,
        gstAmount: 1_000,
        totalIncGST: 11_000,
        amountDue: 11_000,
      },
    });
    const answers = await Promise.all(
      ["one", "two"].map((tab) =>
        recordPayment(
          post(
            `/api/invoices/${invoice.id}/payments`,
            { amount: 3_000, paymentMethod: "CASH", expectedAmountDue: 11_000 },
            `${S}-tab-${tab}`,
          ),
          { params: Promise.resolve({ id: invoice.id }) },
        ),
      ),
    );
    expect(answers.map((a) => a.status).sort()).toEqual([201, 400]);
    const after = await prisma.invoice.findUniqueOrThrow({
      where: { id: invoice.id },
      include: { payments: true },
    });
    expect(after.payments).toHaveLength(1);
    expect(after.amountDue).toBe(8_000);
  });

  it("keeps the answer in the same save as the payment or invoice", async () => {
    const invoice = await prisma.invoice.create({
      data: {
        userId: ids.user,
        invoiceNumber: `${S}-atomic`,
        status: "SENT",
        customerName: "Mock",
        customerEmail: "mock@example.test",
        dueDate: new Date("2026-12-31"),
        subtotalExGST: 10_000,
        gstAmount: 1_000,
        totalIncGST: 11_000,
        amountDue: 11_000,
      },
    });
    const pay = () =>
      recordPayment(
        post(
          `/api/invoices/${invoice.id}/payments`,
          { amount: 3_000, paymentMethod: "CASH", expectedAmountDue: 11_000 },
          `${S}-atomic-pay`,
        ),
        { params: Promise.resolve({ id: invoice.id }) },
      );
    const create = () =>
      createInvoice(
        post(
          "/api/invoices",
          {
            customerName: `${S} atomic`,
            customerEmail: "mock@example.test",
            invoiceDate: "2026-12-01",
            dueDate: "2026-12-31",
            lineItems: [{ description: "Drying", quantity: 1, unitPrice: 10_000 }],
          },
          `${S}-atomic-new`,
        ),
      );
    for (const [send, key] of [
      [pay, `${S}-atomic-pay`],
      [create, `${S}-atomic-new`],
    ] as const) {
      // Saved, and then the server stops before it can keep the answer itself.
      server.stopsAfterSaving = true;
      await expect(send()).rejects.toThrow("the server stopped");
      server.stopsAfterSaving = false;
      const kept = await prisma.idempotencyRecord.findFirstOrThrow({
        where: { scope: ids.user, key },
      });
      expect(kept).toMatchObject({ status: "COMPLETE", responseStatus: 201 });
      const again = await send();
      expect(again.status).toBe(201);
      expect(again.headers.get("Idempotent-Replayed")).toBe("true");
    }
    expect(await prisma.invoicePayment.count({ where: { invoiceId: invoice.id } })).toBe(1);
    expect(
      await prisma.invoice.count({ where: { userId: ids.user, customerName: `${S} atomic` } }),
    ).toBe(1);
  });

  it("gives a new invoice's kept answer only to someone who can open it now", async () => {
    const send = () =>
      createInvoice(
        post(
          "/api/invoices",
          {
            customerName: "Mock",
            customerEmail: "mock@example.test",
            invoiceDate: "2026-12-01",
            dueDate: "2026-12-31",
            lineItems: [{ description: "Drying", quantity: 1, unitPrice: 10_000 }],
          },
          `${S}-new-moved`,
        ),
      );
    const { invoice } = await (await send()).json();
    expect((await send()).status).toBe(201);
    const other = await prisma.user.create({ data: { email: `${S}-other2@test.local` } });
    try {
      await prisma.invoice.update({ where: { id: invoice.id }, data: { userId: other.id } });
      const refused = await send();
      expect(refused.status).toBe(404);
      expect(await refused.json()).not.toHaveProperty("invoice");
    } finally {
      await prisma.invoice.update({ where: { id: invoice.id }, data: { userId: ids.user } });
      await prisma.user.delete({ where: { id: other.id } });
    }
  });

  it("says whether an unanswered payment was recorded", async () => {
    const invoice = await prisma.invoice.create({
      data: {
        userId: ids.user,
        invoiceNumber: `${S}-ask`,
        status: "SENT",
        customerName: "Mock",
        customerEmail: "mock@example.test",
        dueDate: new Date("2026-12-31"),
        subtotalExGST: 10_000,
        gstAmount: 1_000,
        totalIncGST: 11_000,
        amountDue: 11_000,
      },
    });
    const params = { params: Promise.resolve({ id: invoice.id }) };
    const path = `/api/invoices/${invoice.id}/payments`;
    const ask = async (key: string) =>
      (await (
        await paymentAttempt(new NextRequest(`http://localhost${path}?attempt=${key}`), params)
      ).json()).outcome;
    expect(await ask(`${S}-ask-one`)).toBe("not-recorded");
    const body = { amount: 3_000, paymentMethod: "CASH", expectedAmountDue: 11_000 };
    expect((await recordPayment(post(path, body, `${S}-ask-one`), params)).status).toBe(201);
    expect(await ask(`${S}-ask-one`)).toBe("recorded");
    expect((await recordPayment(post(path, body, `${S}-ask-two`), params)).status).toBe(400);
    expect(await ask(`${S}-ask-two`)).toBe("not-recorded");
    // Asked on another invoice, it is not that one's payment.
    const { id: other } = await prisma.invoice.create({
      data: {
        userId: ids.user,
        invoiceNumber: `${S}-ask-other`,
        customerName: "Mock",
        customerEmail: "mock@example.test",
        dueDate: new Date("2026-12-31"),
        subtotalExGST: 10_000,
        gstAmount: 1_000,
        totalIncGST: 11_000,
        amountDue: 11_000,
      },
    });
    const elsewhere = await paymentAttempt(
      new NextRequest(`http://localhost/api/invoices/${other}/payments?attempt=${S}-ask-one`),
      { params: Promise.resolve({ id: other }) },
    );
    expect((await elsewhere.json()).outcome).toBe("not-recorded");
    // Kept answers are cleared after a day. The payment still says so.
    await prisma.idempotencyRecord.deleteMany({ where: { scope: ids.user, key: `${S}-ask-one` } });
    expect(await ask(`${S}-ask-one`)).toBe("recorded");
    // One that is saved while the question is being answered is not called lost.
    const late = `${S}-ask-late`;
    const latest = await prisma.idempotencyRecord.create({
      data: {
        scope: ids.user, key: late, cacheKey: late, fingerprint: "x", status: "PENDING",
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const saveIt = async () => {
      vi.restoreAllMocks();
      await prisma.invoiceAuditLog.create({
        data: { invoiceId: invoice.id, action: "payment_received", description: "late", metadata: { attempt: late } },
      });
      await prisma.idempotencyRecord.update({ where: { id: latest.id }, data: { status: "COMPLETED" } });
    };
    for (const table of [prisma.idempotencyRecord, prisma.invoiceAuditLog]) {
      const find = table.findFirst.bind(table) as (query: unknown) => Promise<unknown>;
      vi.spyOn(table, "findFirst").mockImplementation((async (query: unknown) => {
        const found = await find(query);
        await saveIt();
        return found;
      }) as never);
    }
    expect(await ask(late)).not.toBe("not-recorded");
    // Still being worked on.
    await prisma.idempotencyRecord.create({
      data: {
        scope: ids.user,
        key: `${S}-ask-three`,
        cacheKey: `${S}-ask-three`,
        fingerprint: "x",
        status: "PENDING",
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    expect(await ask(`${S}-ask-three`)).toBe("pending");
    // A day that does not exist, or another country's money, is not guessed at.
    const left = { ...body, expectedAmountDue: 8_000 };
    for (const [n, wrong] of [{ paymentDate: "2026-02-30" }, { currency: "NZD" }].entries()) {
      const refused = await recordPayment(post(path, { ...left, ...wrong }, `${S}-ask-wrong-${n}`), params);
      expect(refused.status, JSON.stringify(wrong)).toBe(400);
    }
    expect(await prisma.invoicePayment.count({ where: { invoiceId: invoice.id } })).toBe(1);
    expect(
      (
        await paymentAttempt(
          new NextRequest(`http://localhost/api/invoices/none/payments?attempt=${S}-ask-one`),
          { params: Promise.resolve({ id: "none" }) },
        )
      ).status,
    ).toBe(404);
  });
});
