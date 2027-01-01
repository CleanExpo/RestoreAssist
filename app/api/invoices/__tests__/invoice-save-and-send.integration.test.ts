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

vi.mock("@/lib/cloudinary", () => ({
  uploadPDFToCloudinary: async () => ({ url: "https://files.example.test/a.pdf" }),
}));

import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { lastEmailUnconfirmed } from "@/lib/invoices/email-not-confirmed";
import { GET as LIST, POST } from "../route";
import { DELETE, PUT } from "../[id]/route";
import { GET as PDF } from "../[id]/pdf/route";
import { POST as SEND } from "../[id]/send/route";
import { GET as OPEN_LINK } from "../public/[token]/route";

const S = `inv-save-send-${Date.now().toString(36)}`;
let userId = "";

const json = (method: string, path: string, body?: unknown) =>
  new NextRequest(`http://localhost/api/invoices${path}`, {
    method,
    body: body === undefined ? undefined : JSON.stringify(body),
    headers: {
      "content-type": "application/json",
      // Making an invoice needs one of its own.
      ...(path === "" ? { "Idempotency-Key": crypto.randomUUID() } : {}),
    },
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
        { description: "New line", quantity: 1, unitPrice: 5000, gstRate: 10 },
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
  });

  it("refuses a saved line's id on a new invoice, and makes nothing", async () => {
    const before = await draft();
    const count = () => prisma.invoice.count({ where: { userId } });
    const had = await count();
    const res = await POST(
      json("POST", "", {
        customerName: "Synthetic Customer",
        customerEmail: "synthetic@example.test",
        dueDate: new Date(Date.now() + 864e5).toISOString(),
        lineItems: [{ id: before.lineItems[0].id, description: "Drying", quantity: 1, unitPrice: 10000 }],
      }),
    );
    expect(res.status).toBe(400);
    expect(await count()).toBe(had);
  });

  it("gives the list the last email, for it to say when that wasn't confirmed", async () => {
    const invoice = await draft();
    await send(invoice.id);
    await prisma.invoiceEmail.updateMany({ where: { invoiceId: invoice.id }, data: { resendEmailId: null } });
    const { invoices } = await (await LIST(json("GET", "?limit=100"))).json();
    const listed = invoices.find(({ id }: { id: string }) => id === invoice.id);
    expect(listed.emails).toMatchObject([{ emailType: "SENT", resendEmailId: null }]);
    expect(lastEmailUnconfirmed(listed)).toBe(true);
  });

  it("refuses a line this invoice does not have, and changes nothing", async () => {
    const other = await draft();
    const invoice = await draft();
    const line = { description: "Changed", quantity: 1, unitPrice: 5000, gstRate: 10 };
    for (const id of [other.lineItems[0].id, "gone"]) {
      const res = await put(invoice.id, {
        expectedUpdatedAt: invoice.updatedAt,
        lineItems: [{ ...line, id }],
      });
      expect(res.status, id).toBe(400);
    }
    for (const { id, lineItems, updatedAt } of [other, invoice]) {
      const now = await saved(id);
      expect(now.updatedAt.toISOString()).toBe(updatedAt);
      expect(now.lineItems).toMatchObject([{ id: lineItems[0].id, description: "Drying" }]);
    }
  });

  it("takes no more off with a Rounding line than the invoice was generated with", async () => {
    const rounding = { description: "Rounding", category: "Rounding", quantity: 1, unitPrice: -50 };
    const drying = { description: "Drying", quantity: 1, unitPrice: 10000 };
    const add = await POST(
      json("POST", "", {
        customerName: "Mock",
        customerEmail: "mock@example.test",
        invoiceDate: "2026-12-01",
        dueDate: "2026-12-31",
        lineItems: [drying, rounding],
      }),
    );
    expect(add.status).toBe(400);

    const invoice = await draft([drying, { ...rounding, unitPrice: 0 }]);
    const { id } = invoice.lineItems[1];
    await prisma.invoiceLineItem.update({
      where: { id },
      data: { unitPrice: -50, subtotal: -50, gstAmount: -5, total: -55 },
    });
    const edit = (unitPrice: number) =>
      put(invoice.id, {
        expectedUpdatedAt: invoice.updatedAt,
        lineItems: [{ ...drying, id: invoice.lineItems[0].id }, { ...rounding, id, unitPrice }],
      });
    expect((await edit(-51)).status).toBe(400);
    expect((await edit(-50)).status).toBe(200);
    expect((await saved(invoice.id)).subtotalExGST).toBe(9950);
  });

  it("clears the last customer's details when both the name and the email are new", async () => {
    const invoice = await draft();
    const details = { customerPhone: "07 1", customerAddress: "1 Example St", customerABN: "11 111 111 111" };
    let { updatedAt } = await prisma.invoice.update({ where: { id: invoice.id }, data: details });
    // A corrected name is the same customer.
    const fixed = await put(invoice.id, { expectedUpdatedAt: updatedAt, customerName: "Synthetic Customer Pty Ltd" });
    expect(fixed.status).toBe(200);
    expect(await saved(invoice.id)).toMatchObject(details);
    ({ updatedAt } = await saved(invoice.id));
    const other = await put(invoice.id, {
      expectedUpdatedAt: updatedAt,
      customerName: "Someone Else",
      customerEmail: "else@example.test",
    });
    expect(other.status).toBe(200);
    expect(await saved(invoice.id)).toMatchObject({
      customerPhone: null,
      customerAddress: null,
      customerABN: null,
    });
  });

  it("keeps details through a change of customer only when they are said to be theirs", async () => {
    const invoice = await draft();
    const details = { customerPhone: "07 1", customerAddress: "1 Example St", customerABN: "11 111 111 111" };
    const { updatedAt } = await prisma.invoice.update({ where: { id: invoice.id }, data: details });
    const customerEmail = "else@example.test";
    for (const change of [
      { customerEmail },
      { customerEmail, customerName: "Someone Else", ...details },
      // Written another way, they are still the last customer's.
      {
        customerEmail,
        customerName: "Someone Else",
        customerPhone: null,
        customerAddress: " 1 EXAMPLE ST. ",
        customerABN: null,
      },
      // So is a name that was left as it was.
      { customerEmail, customerPhone: null, customerAddress: null, customerABN: null },
      { customerEmail, customerPhone: null, customerAddress: "2 Example St" },
    ]) {
      const refused = await put(invoice.id, { expectedUpdatedAt: updatedAt, ...change });
      expect(refused.status).toBe(400);
    }
    expect(await saved(invoice.id)).toMatchObject({ customerEmail: invoice.customerEmail, ...details });
    const own = { customerEmail, customerName: "Someone Else", customerPhone: null, customerAddress: "2 Example St", customerABN: null };
    expect((await put(invoice.id, { expectedUpdatedAt: updatedAt, ...own })).status).toBe(200);
    const next = await saved(invoice.id);
    expect(next).toMatchObject(own);
    const confirmed = { customerEmail: "fixed@example.test", customerConfirmed: true };
    expect((await put(invoice.id, { expectedUpdatedAt: next.updatedAt, ...confirmed })).status).toBe(200);
    expect(await saved(invoice.id)).toMatchObject({ customerEmail: "fixed@example.test", customerAddress: "2 Example St" });
  });

  it("makes nothing without a key to know a second try by", async () => {
    const request = json("POST", "", {
      customerName: "No Key",
      customerEmail: "mock@example.test",
      invoiceDate: "2026-12-01",
      dueDate: "2026-12-31",
      lineItems: [{ description: "Drying", quantity: 1, unitPrice: 10000 }],
    });
    request.headers.delete("Idempotency-Key");
    expect((await POST(request)).status).toBe(409);
    expect(await prisma.invoice.count({ where: { userId, customerName: "No Key" } })).toBe(0);
  });

  it("says what is missing before asking for a reload", async () => {
    const request = json("POST", "", { amount: 1000 });
    request.headers.delete("Idempotency-Key");
    const response = await POST(request);
    expect(response.status).toBe(400);
    expect(JSON.stringify(await response.json())).toContain("Customer name and email are required");
  });

  it("deletes only the version the person was looking at", async () => {
    const invoice = await draft();
    const remove = (query: string) =>
      DELETE(json("DELETE", `/${invoice.id}${query}`), { params: Promise.resolve({ id: invoice.id }) });
    const at = (when: string) => `?expectedUpdatedAt=${encodeURIComponent(when)}`;
    const change = await put(invoice.id, { expectedUpdatedAt: invoice.updatedAt, customerName: "Changed" });
    expect(change.status).toBe(200);
    expect((await remove("")).status).toBe(409);
    expect((await remove(at(invoice.updatedAt))).status).toBe(409);
    const now = await saved(invoice.id);
    expect((await remove(at(now.updatedAt.toISOString()))).status).toBe(200);
    expect(await prisma.invoice.count({ where: { id: invoice.id } })).toBe(0);
  });

  it("keeps a footer that was emptied empty, and refuses a due date before the invoice's", async () => {
    const invoice = await draft();
    const version = async () => (await saved(invoice.id)).updatedAt;
    const change = async (body: object) => (await put(invoice.id, { expectedUpdatedAt: await version(), ...body })).status;
    expect(await change({ footer: null })).toBe(200);
    expect((await saved(invoice.id)).footer).toBeNull();
    expect(await change({ footer: "Thanks" })).toBe(200);
    for (let i = 0; i < 2; i++) {
      expect(await change({ footer: null })).toBe(200);
      expect((await saved(invoice.id)).footer).toBe("");
    }
    expect(await change({ invoiceDate: "2026-12-10", dueDate: "2026-12-09" })).toBe(400);
    expect(await change({ invoiceDate: "2026-12-10", dueDate: "2026-12-10" })).toBe(200);
  });

  it("is no longer linked to a client once it names another customer", async () => {
    const client = await prisma.client.create({
      data: { userId, name: "Linked Client", email: "linked@example.test" },
    });
    const invoice = await draft();
    const { updatedAt } = await prisma.invoice.update({
      where: { id: invoice.id },
      data: { clientId: client.id },
    });
    const body = { customerName: "Someone Else", customerEmail: "else@example.test" };
    expect((await put(invoice.id, { expectedUpdatedAt: updatedAt, customerName: body.customerName })).status).toBe(200);
    expect((await saved(invoice.id)).clientId).toBe(client.id);
    const other = { customerName: "Third Person", customerEmail: "third@example.test" };
    const { updatedAt: next } = await saved(invoice.id);
    expect((await put(invoice.id, { expectedUpdatedAt: next, ...other })).status).toBe(200);
    expect((await saved(invoice.id)).clientId).toBeNull();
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
          invoiceDate: "2026-12-01",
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
      { customerEmail: "not an address" },
      { lineItems: [{ ...line, quantity: 0 }] },
      { lineItems: [{ ...line, unitPrice: 1099.9 }] },
    ];
    for (const body of wrong) {
      const name = JSON.stringify(body);
      expect((await put(invoice.id, { expectedUpdatedAt: invoice.updatedAt, ...body })).status, name).toBe(400);
      const made = await POST(
        json("POST", "", {
          customerName: "Mock",
          customerEmail: "mock@example.test",
          invoiceDate: "2026-12-01",
          dueDate: "2026-12-31",
          lineItems: [line],
          ...body,
        }),
      );
      expect(made.status, name).toBe(400);
    }
    expect((await saved(invoice.id)).updatedAt.toISOString()).toBe(invoice.updatedAt);
  });

  it("is never due before it is dated, also when it is dated today by leaving the date out", async () => {
    const make = (dueDate: string) =>
      POST(
        json("POST", "", {
          customerName: "Mock",
          customerEmail: "mock@example.test",
          dueDate,
          lineItems: [{ description: "Drying", quantity: 1, unitPrice: 10000 }],
        }),
      );
    expect((await make(new Date(Date.now() - 2 * 864e5).toISOString().slice(0, 10))).status).toBe(400);
    expect((await make(new Date(Date.now() + 2 * 864e5).toISOString().slice(0, 10))).status).toBe(201);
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
    // A payment by hand does not show it arrived. Opening it since does.
    const [{ sentAt }] = after.emails;
    const viewed = (ms: number) => new Date(sentAt.getTime() + ms);
    expect(lastEmailUnconfirmed({ ...after, status: "PARTIALLY_PAID" })).toBe(true);
    expect(lastEmailUnconfirmed({ ...after, status: "VIEWED", viewedDate: viewed(-1000) })).toBe(true);
    expect(lastEmailUnconfirmed({ ...after, status: "VIEWED", viewedDate: viewed(1000) })).toBe(false);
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
      (await put(invoice.id, { expectedUpdatedAt: updatedAt, customerEmail: "next@example.test", customerName: "Next Mock" })).status,
    ).toBe(200);
    expect((await saved(invoice.id)).publicToken).toBeNull();

    // So does a new email alone, even for what is said to be the same customer.
    const again = await prisma.invoice.update({
      where: { id: invoice.id },
      data: { publicToken: `${S}-first-customer` },
    });
    const corrected = { expectedUpdatedAt: again.updatedAt, customerEmail: "right@example.test", customerConfirmed: true };
    expect((await put(invoice.id, corrected)).status).toBe(200);
    expect(await saved(invoice.id)).toMatchObject({ customerName: "Next Mock", publicToken: null });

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

  it("stays the same version when only its PDF is made", async () => {
    const invoice = await draft();
    const res = await PDF(json("GET", `/${invoice.id}/pdf`), { params: Promise.resolve({ id: invoice.id }) });
    expect(res.status).toBe(200);
    const after = await saved(invoice.id);
    expect(after.pdfUrl).toBe("https://files.example.test/a.pdf");
    // So a page that was open before can still save it.
    expect(after.updatedAt.toISOString()).toBe(invoice.updatedAt);
  });

  it("marks a sent invoice viewed, and never undoes a payment that landed as it was opened", async () => {
    const open = async (paidMeanwhile: boolean) => {
      const invoice = await draft();
      expect((await send(invoice.id)).status).toBe(200);
      const { publicToken } = await saved(invoice.id);
      const update = prisma.invoice.updateMany;
      const spy = vi.spyOn(prisma.invoice, "updateMany").mockImplementationOnce((async (
        args: Parameters<typeof update>[0],
      ) => {
        if (paidMeanwhile) {
          await prisma.invoice.update({ where: { id: invoice.id }, data: { status: "PARTIALLY_PAID" } });
        }
        return update(args);
      }) as never);
      const res = await OPEN_LINK(json("GET", `/public/${publicToken}`), {
        params: Promise.resolve({ token: publicToken! }),
      });
      expect(res.status).toBe(200);
      await vi.waitFor(async () => expect((await saved(invoice.id)).viewedDate).toBeTruthy());
      spy.mockRestore();
      return (await saved(invoice.id)).status;
    };
    expect(await open(false)).toBe("VIEWED");
    expect(await open(true)).toBe("PARTIALLY_PAID");
  });

  it("does not send again while the first email is still going out", async () => {
    const invoice = await draft();
    let second!: Response;
    sendTransactionalEmail.mockImplementationOnce(async () => {
      // Someone else, on a page that shows it as sent.
      second = await send(invoice.id);
      return { data: { id: "mail_1" }, error: null };
    });
    expect((await send(invoice.id)).status).toBe(200);
    expect(second.status).toBe(409);
    expect(sendTransactionalEmail).toHaveBeenCalledTimes(1);
    // Once it is answered for, it can go again.
    expect((await send(invoice.id)).status).toBe(200);
    expect(sendTransactionalEmail).toHaveBeenCalledTimes(2);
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
    for (let i = 0; i < times; i++) {
      spy.mockImplementationOnce(() => {
        throw new Error("db");
      });
    }
    expect((await send(invoice.id)).status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(2);
    spy.mockRestore();
    const after = await saved(invoice.id);
    expect(after.status).toBe("SENT");
    expect(after.emails).toMatchObject([{ resendEmailId: reference }]);
    // The history says it went only once the email's reference is kept.
    expect(
      await prisma.invoiceAuditLog.findMany({
        where: { invoiceId: invoice.id, action: "sent" },
        select: { description: true },
      }),
    ).toEqual([
      {
        description: reference
          ? `Invoice sent to ${invoice.customerEmail}`
          : `Sending the invoice to ${invoice.customerEmail}: not confirmed yet`,
      },
    ]);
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

  it("does not say it was sent when it was paid while the email was being refused", async () => {
    const invoice = await draft();
    sendTransactionalEmail.mockImplementation(async () => {
      await prisma.invoice.update({
        where: { id: invoice.id },
        data: { status: "PARTIALLY_PAID", amountPaid: 100, amountDue: { decrement: 100 } },
      });
      return { data: null, error: { name: "mailtrap_422", message: "no" } };
    });
    expect((await send(invoice.id)).status).toBe(503);
    expect(await saved(invoice.id)).toMatchObject({ status: "PARTIALLY_PAID", amountPaid: 100, sentDate: null, emails: [] });
  });

  it.each([
    ["taken off", null],
    ["replaced", `${S}-replaced`],
  ])("leaves the link as it is when it was %s while the email was being refused", async (_name, link) => {
    const invoice = await draft();
    expect((await send(invoice.id)).status).toBe(200);
    await prisma.invoiceEmail.updateMany({ where: { invoiceId: invoice.id }, data: { resendEmailId: "sent-1" } });
    sendTransactionalEmail.mockImplementation(async () => {
      await prisma.invoice.update({ where: { id: invoice.id }, data: { publicToken: link } });
      return { data: null, error: { name: "mailtrap_422", message: "no" } };
    });
    expect((await send(invoice.id)).status).toBe(503);
    expect(await saved(invoice.id)).toMatchObject({ status: "SENT", publicToken: link });
  });

  it("isn't left as sent when it was synced while the email was being refused", async () => {
    const invoice = await draft();
    sendTransactionalEmail.mockImplementation(async () => {
      await prisma.invoice.update({ where: { id: invoice.id }, data: { externalSyncStatus: "SYNCED" } });
      return { data: null, error: { name: "mailtrap_422", message: "no" } };
    });
    expect((await send(invoice.id)).status).toBe(503);
    expect(await saved(invoice.id)).toMatchObject({
      status: "DRAFT", sentDate: null, publicToken: null, externalSyncStatus: "SYNCED", emails: [],
    });
    expect(await prisma.invoiceAuditLog.count({ where: { invoiceId: invoice.id, action: "sent" } })).toBe(0);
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
