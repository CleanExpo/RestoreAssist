/**
 * Saving and sending an invoice on real Postgres, through the real handlers.
 * Only the session and the email provider are stand-ins.
 *
 * Runs only when DATABASE_URL is set (`npm run test:db`).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const getServerSession = vi.fn();
vi.mock("next-auth", () => ({
  getServerSession: (...a: unknown[]) => getServerSession(...a),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
const sendTransactionalEmail = vi.hoisted(() => vi.fn());
vi.mock("@/lib/email/send-transactional", async (original) => ({
  ...(await original<typeof import("@/lib/email/send-transactional")>()),
  sendTransactionalEmail,
}));
vi.mock("@/lib/email/resolve-platform-config", async (original) => ({
  ...(await original<typeof import("@/lib/email/resolve-platform-config")>()),
  isEmailServiceConfigured: () => true,
}));

import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { lastEmailUnconfirmed } from "@/lib/invoices/email-not-confirmed";
import { POST } from "../route";
import { PUT } from "../[id]/route";
import { POST as SEND } from "../[id]/send/route";

const S = `inv-save-send-${Date.now().toString(36)}`;
let userId = "";

const json = (method: string, path: string, body?: unknown) =>
  new NextRequest(`http://localhost/api/invoices${path}`, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });

async function draft(lineItems: object[] = [{ description: "Drying", quantity: 1, unitPrice: 10000 }]) {
  const res = await POST(
    json("POST", "", {
      customerName: "Synthetic Customer",
      customerEmail: "synthetic@example.test",
      dueDate: new Date(Date.now() + 864e5).toISOString(),
      lineItems,
    }),
  );
  expect(res.status).toBe(201);
  return (await res.json()).invoice as {
    id: string;
    updatedAt: string;
    lineItems: Array<{ id: string }>;
  };
}
const put = (id: string, body: object) =>
  PUT(json("PUT", `/${id}`, body), { params: Promise.resolve({ id }) });
/** Sends what is saved now, unless told what the sender was looking at. */
const send = async (id: string, expectedUpdatedAt?: string | null, key?: string) => {
  const shown =
    expectedUpdatedAt === undefined
      ? (await prisma.invoice.findUniqueOrThrow({ where: { id } })).updatedAt.toISOString()
      : expectedUpdatedAt;
  const request = json("POST", `/${id}/send`, { expectedUpdatedAt: shown });
  if (key) request.headers.set("Idempotency-Key", key);
  return SEND(request, {
    params: Promise.resolve({ id }),
  });
};
const saved = (id: string) =>
  prisma.invoice.findUniqueOrThrow({
    where: { id },
    include: { lineItems: { orderBy: { sortOrder: "asc" } }, emails: true },
  });

/** Connections waiting for this transaction, and for no other test's. */
const waitingOn = (tx: Prisma.TransactionClient) =>
  tx.$queryRaw<unknown[]>`SELECT "pid" FROM pg_locks WHERE NOT "granted" AND pg_backend_pid() = ANY(pg_blocking_pids("pid"))`;

describe.skipIf(!process.env.DATABASE_URL)("saving and sending an invoice", () => {
  beforeAll(async () => {
    const u = await prisma.user.create({
      data: { email: `${S}@test.local`, role: "ADMIN", subscriptionStatus: "TRIAL" },
    });
    userId = u.id;
    const org = await prisma.organization.create({
      data: { name: S, ownerId: u.id, country: "AU" },
    });
    await prisma.user.update({ where: { id: u.id }, data: { organizationId: org.id } });
  });
  beforeEach(() => {
    getServerSession.mockResolvedValue({ user: { id: userId } });
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("SENDER_EMAIL", "sender@example.test");
    sendTransactionalEmail.mockReset().mockResolvedValue({ data: { id: "mail_1" }, error: null });
  });
  afterAll(async () => {
    await prisma.idempotencyRecord.deleteMany({ where: { scope: userId } });
    await prisma.invoice.deleteMany({ where: { userId } });
    await prisma.invoiceSequence.deleteMany({ where: { userId } });
    await prisma.report.deleteMany({ where: { userId } });
    await prisma.client.deleteMany({ where: { userId } });
    await prisma.user.updateMany({ where: { id: userId }, data: { organizationId: null } });
    await prisma.organization.deleteMany({ where: { ownerId: userId } });
    await prisma.user.deleteMany({ where: { id: userId } });
  });

  it("keeps what the edit form does not show on each line", async () => {
    const other = await draft();
    const invoice = await draft([
      { description: "Drying", quantity: 1, unitPrice: 10000 },
      { description: "Labour", quantity: 1, unitPrice: 20000 },
    ]);
    const [first, second] = invoice.lineItems;
    await prisma.invoiceLineItem.update({
      where: { id: second.id },
      data: { xeroAccountCode: "215", code: "LAB-1", unit: "hr" },
    });

    const res = await put(invoice.id, {
      expectedUpdatedAt: invoice.updatedAt,
      lineItems: [
        { id: second.id, description: "Labour, two people", quantity: 2, unitPrice: 20000, gstRate: 10 },
        { id: other.lineItems[0].id, description: "New line", quantity: 1, unitPrice: 5000, gstRate: 10 },
      ],
    });
    expect(res.status).toBe(200);

    const after = await saved(invoice.id);
    expect(after.lineItems).toHaveLength(2);
    expect(after.lineItems[0]).toMatchObject({
      id: second.id,
      description: "Labour, two people",
      subtotal: 40000,
      xeroAccountCode: "215",
      code: "LAB-1",
      unit: "hr",
    });
    expect(after.lineItems.map((l) => l.id)).not.toContain(first.id);
    expect(after.subtotalExGST).toBe(45000);
    // Another invoice's line is not taken from it.
    expect((await saved(other.id)).lineItems[0]).toMatchObject({
      id: other.lineItems[0].id,
      description: "Drying",
    });
  });

  it("keeps nothing of the last customer when the invoice goes to another client", async () => {
    const client = await prisma.client.create({
      data: { userId, name: "Next Client", email: "next@example.test" },
    });
    const invoice = await draft();
    const linked = await prisma.invoice.update({
      where: { id: invoice.id },
      data: { customerPhone: "07 1", customerAddress: "1 Example St", customerABN: "11 111 111 111" },
    });
    // Another client's id alone does not say whose name goes on the invoice.
    const alone = await put(invoice.id, {
      expectedUpdatedAt: linked.updatedAt,
      clientId: client.id,
    });
    expect(alone.status).toBe(400);
    const moved = await put(invoice.id, {
      expectedUpdatedAt: linked.updatedAt,
      clientId: client.id,
      customerName: "Next Client",
      customerEmail: "next@example.test",
    });
    expect(moved.status).toBe(200);
    const now = await saved(invoice.id);
    expect(now).toMatchObject({
      clientId: client.id,
      customerName: "Next Client",
      customerPhone: null,
      customerAddress: null,
      customerABN: null,
    });
    // The same when the client is taken off.
    const withPhone = await prisma.invoice.update({
      where: { id: invoice.id },
      data: { customerPhone: "07 2" },
    });
    expect(
      (await put(invoice.id, { expectedUpdatedAt: withPhone.updatedAt, clientId: null })).status,
    ).toBe(400);
    const typed = await put(invoice.id, {
      expectedUpdatedAt: withPhone.updatedAt,
      clientId: null,
      customerName: "By Hand",
      customerEmail: "hand@example.test",
    });
    expect(typed.status).toBe(200);
    expect(await saved(invoice.id)).toMatchObject({ clientId: null, customerPhone: null });
  });

  it("takes a line's source only from the invoice's own estimate", async () => {
    const estimate = async () => {
      const report = await prisma.report.create({
        data: {
          userId,
          title: S,
          clientName: "Mock",
          propertyAddress: "1 Example St",
          hazardType: "WATER",
          insuranceType: "BUILDING",
        },
      });
      return prisma.estimate.create({
        data: {
          userId,
          reportId: report.id,
          createdBy: userId,
          updatedBy: userId,
          lineItems: {
            create: {
              category: "Labour",
              description: "Drying",
              qty: 1,
              unit: "hr",
              rate: 100,
              subtotal: 100,
              createdBy: userId,
            },
          },
        },
        include: { lineItems: true },
      });
    };
    const mine = await estimate();
    const other = await estimate();
    const line = { description: "Drying", quantity: 1, unitPrice: 10000 };
    const create = (estimateId: string | undefined, estimateLineItemId: string) =>
      POST(
        json("POST", "", {
          customerName: "Mock",
          customerEmail: "mock@example.test",
          dueDate: "2026-12-31",
          estimateId,
          lineItems: [{ ...line, estimateLineItemId }],
        }),
      );
    expect((await create(mine.id, other.lineItems[0].id)).status).toBe(400);
    expect((await create(undefined, mine.lineItems[0].id)).status).toBe(400);
    const made = await create(mine.id, mine.lineItems[0].id);
    expect(made.status).toBe(201);
    const { invoice } = await made.json();
    const edit = (estimateLineItemId: string, expectedUpdatedAt: unknown) =>
      put(invoice.id, {
        expectedUpdatedAt,
        lineItems: [{ ...line, id: invoice.lineItems[0].id, estimateLineItemId }],
      });
    expect((await edit(other.lineItems[0].id, invoice.updatedAt)).status).toBe(400);
    expect((await saved(invoice.id)).lineItems[0].estimateLineItemId).toBe(mine.lineItems[0].id);
    expect((await edit(mine.lineItems[0].id, invoice.updatedAt)).status).toBe(200);
  });

  it("refuses what it would otherwise have to guess, when making and when changing", async () => {
    const invoice = await draft();
    const line = { description: "Drying", quantity: 1, unitPrice: 10000 };
    const wrong: object[] = [
      { lineItems: [] },
      { lineItems: {} },
      { lineItems: null },
      { lineItems: [{ ...line, quantity: "2hours" }] },
      { lineItems: [{ ...line, gstRate: 15 }] },
      { lineItems: [{ ...line, unitPrice: 2_000_000_000 }], discountAmount: 1_999_999_999 },
      { dueDate: "2026-02-30" },
      { currency: "NZD" },
      { discountAmount: true },
      { shippingAmount: [100] },
      { customerName: " " },
    ];
    for (const body of wrong) {
      const name = JSON.stringify(body);
      expect((await put(invoice.id, { expectedUpdatedAt: invoice.updatedAt, ...body })).status, name).toBe(400);
      const made = await POST(
        json("POST", "", {
          customerName: "Mock",
          customerEmail: "mock@example.test",
          dueDate: "2026-12-31",
          lineItems: [line],
          ...body,
        }),
      );
      expect(made.status, name).toBe(400);
    }
    expect((await saved(invoice.id)).updatedAt.toISOString()).toBe(invoice.updatedAt);
  });

  it("refuses an edit made while the email is going out", async () => {
    const invoice = await draft();
    let edit!: Promise<Response>;
    sendTransactionalEmail.mockImplementation(async () => {
      // Marked sent, with its link and history, before the email goes: that is
      // also what a server that stops here leaves behind.
      const now = await saved(invoice.id);
      expect(now.status).toBe("SENT");
      expect(now.publicToken).toBeTruthy();
      expect(now.emails).toMatchObject([{ resendEmailId: null }]);
      edit = put(invoice.id, {
        expectedUpdatedAt: now.updatedAt,
        lineItems: [{ description: "Changed", quantity: 1, unitPrice: 99900 }],
      });
      return { data: { id: "mail_1" }, error: null };
    });

    expect((await send(invoice.id)).status).toBe(200);
    expect((await edit).status).toBe(409);
    const after = await saved(invoice.id);
    expect(after).toMatchObject({ status: "SENT", totalIncGST: 11000 });
    expect(after.emails).toHaveLength(1);
  });

  it("sends nothing when the invoice changed after it was read", async () => {
    const invoice = await draft();
    const read = prisma.invoice.findUnique;
    const spy = vi.spyOn(prisma.invoice, "findUnique").mockImplementationOnce((async (
      args: Parameters<typeof read>[0],
    ) => {
      const before = await read(args);
      await prisma.invoice.update({ where: { id: invoice.id }, data: { notes: "Changed" } });
      return before;
    }) as never);

    expect((await send(invoice.id)).status).toBe(409);
    spy.mockRestore();
    expect(sendTransactionalEmail).not.toHaveBeenCalled();
    expect((await saved(invoice.id)).status).toBe("DRAFT");
  });

  it("puts everything back when the provider refuses the email", async () => {
    const invoice = await draft();
    const before = await saved(invoice.id);
    sendTransactionalEmail.mockResolvedValue({
      data: null,
      error: { name: "mailtrap_422", message: "no" },
    });
    expect((await send(invoice.id)).status).toBe(503);
    expect(await saved(invoice.id)).toEqual(before);
    expect(
      await prisma.invoiceAuditLog.count({ where: { invoiceId: invoice.id, action: "sent" } }),
    ).toBe(0);
    // The page still shows the version it can send.
    sendTransactionalEmail.mockResolvedValue({ data: { id: "mail_1" }, error: null });
    expect((await send(invoice.id, invoice.updatedAt)).status).toBe(200);
  });

  it.each([
    ["never answers", () => Promise.reject(new Error("timed out"))],
    ["times out", () => Promise.resolve({ data: null, error: { name: "send_failed", message: "timeout" } })],
    ["gives no receipt", () => Promise.resolve({ data: null, error: { name: "mailtrap_missing_receipt" } })],
  ])("keeps the link and does not send twice when the provider %s", async (_, answer) => {
    const invoice = await draft();
    sendTransactionalEmail.mockImplementation(answer);
    const key = `${S}-unknown-${_.replaceAll(" ", "-")}`;
    const first = await send(invoice.id, invoice.updatedAt, key);
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({
      confirmed: false,
      message: expect.stringMatching(/could not confirm/),
    });
    const [email] = sendTransactionalEmail.mock.calls[0] as [{ html: string }];
    const after = await saved(invoice.id);
    expect(after.status).toBe("SENT");
    // The email may have arrived, so its link opens and its history is kept.
    expect(email.html).toContain(after.publicToken);
    expect(after.emails).toMatchObject([{ resendEmailId: null }]);
    expect(lastEmailUnconfirmed(after)).toBe(true);
    // Trying again gets the same answer, not a second email.
    expect((await send(invoice.id, invoice.updatedAt, key)).status).toBe(200);
    expect(sendTransactionalEmail).toHaveBeenCalledTimes(1);
  });

  it("gives each customer of a draft their own link", async () => {
    const invoice = await draft();
    await prisma.invoice.update({
      where: { id: invoice.id },
      data: {
        publicToken: `${S}-first-customer`,
        publicTokenExpiresAt: new Date(Date.now() + 864e5),
      },
    });
    const { updatedAt } = await saved(invoice.id);
    expect(
      (await put(invoice.id, { expectedUpdatedAt: updatedAt, customerEmail: "next@example.test" })).status,
    ).toBe(200);
    expect((await saved(invoice.id)).publicToken).toBeNull();

    // And one still on a draft is replaced when it is sent.
    await prisma.invoice.update({
      where: { id: invoice.id },
      data: { publicToken: `${S}-first-customer` },
    });
    expect((await send(invoice.id)).status).toBe(200);
    const first = (await saved(invoice.id)).publicToken;
    expect(first).toBeTruthy();
    expect(first).not.toBe(`${S}-first-customer`);
    // Sending it again keeps the link that customer already has.
    expect((await send(invoice.id)).status).toBe(200);
    expect((await saved(invoice.id)).publicToken).toBe(first);
  });

  it("sends one email when two sends arrive together", async () => {
    const invoice = await draft();
    sendTransactionalEmail.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
      return { data: { id: "mail_1" }, error: null };
    });
    const read = prisma.invoice.findUnique;
    let waiting = 0;
    let go!: () => void;
    const both = new Promise<void>((resolve) => (go = resolve));
    const spy = vi.spyOn(prisma.invoice, "findUnique").mockImplementation((async (
      args: Parameters<typeof read>[0],
    ) => {
      const before = await read(args);
      if (++waiting === 2) go();
      await both;
      return before;
    }) as never);
    const sent = await Promise.all([send(invoice.id), send(invoice.id)]);
    spy.mockRestore();
    expect(waiting).toBe(2);
    expect(sent.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(sendTransactionalEmail).toHaveBeenCalledTimes(1);
  });

  it("sends nothing when it could not first be saved as sent", async () => {
    const invoice = await draft();
    let sent!: ReturnType<typeof send>;
    await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "Invoice" WHERE "id" = ${invoice.id} FOR UPDATE`;
        sent = send(invoice.id);
        await vi.waitFor(async () => expect(await waitingOn(tx)).not.toHaveLength(0), {
          timeout: 5_000,
        });
        await new Promise((resolve) => setTimeout(resolve, 5_600));
      },
      { timeout: 15_000 },
    );
    expect((await sent).status).toBeGreaterThanOrEqual(500);
    expect(sendTransactionalEmail).not.toHaveBeenCalled();
    expect(await saved(invoice.id)).toMatchObject({ status: "DRAFT", publicToken: null, emails: [] });
    // Nothing is left in the way of sending it again.
    expect((await send(invoice.id)).status).toBe(200);
  }, 30_000);

  it.each([
    [1, "mail_1"],
    [2, null],
  ])("answers sent when saving the email's reference fails %i time(s)", async (times, reference) => {
    const invoice = await draft();
    const spy = vi.spyOn(prisma.invoiceEmail, "update");
    for (let i = 0; i < times; i++) spy.mockRejectedValueOnce(new Error("db"));
    expect((await send(invoice.id)).status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(2);
    spy.mockRestore();
    const after = await saved(invoice.id);
    expect(after.status).toBe("SENT");
    expect(after.emails).toMatchObject([{ resendEmailId: reference }]);
    expect(
      await prisma.invoiceAuditLog.count({ where: { invoiceId: invoice.id, action: "sent" } }),
    ).toBe(1);
  });

  it("leaves the invoice as it is when something happened to it before a refusal", async () => {
    const invoice = await draft();
    sendTransactionalEmail.mockImplementation(async () => {
      await prisma.invoice.update({ where: { id: invoice.id }, data: { status: "VIEWED" } });
      return { data: null, error: { name: "mailtrap_422", message: "no" } };
    });
    expect((await send(invoice.id)).status).toBe(503);
    const after = await saved(invoice.id);
    expect(after.status).toBe("VIEWED");
    expect(after.publicToken).toBeTruthy();
  });

  it("sends only the version the sender was looking at", async () => {
    const invoice = await draft();
    // Two pages open on the same draft: the first one sends it.
    expect((await send(invoice.id, invoice.updatedAt)).status).toBe(200);
    expect((await send(invoice.id, invoice.updatedAt)).status).toBe(409);
    expect(sendTransactionalEmail).toHaveBeenCalledTimes(1);

    const edited = await draft();
    const change = await put(edited.id, {
      expectedUpdatedAt: edited.updatedAt,
      lineItems: [{ description: "Drying", quantity: 2, unitPrice: 10000, gstRate: 10 }],
    });
    expect(change.status).toBe(200);
    expect((await send(edited.id, edited.updatedAt)).status).toBe(409);
    // A page from before this rule does not say what it was showing.
    expect((await send(edited.id, null)).status).toBe(409);
    expect(await saved(edited.id)).toMatchObject({ status: "DRAFT", emails: [] });
    expect(sendTransactionalEmail).toHaveBeenCalledTimes(1);
  });
});
