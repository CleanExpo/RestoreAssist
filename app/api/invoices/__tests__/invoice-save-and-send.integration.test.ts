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

import { prisma } from "@/lib/prisma";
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
const send = (id: string) =>
  SEND(json("POST", `/${id}/send`), { params: Promise.resolve({ id }) });
const saved = (id: string) =>
  prisma.invoice.findUniqueOrThrow({
    where: { id },
    include: { lineItems: { orderBy: { sortOrder: "asc" } }, emails: true },
  });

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
    await prisma.invoice.deleteMany({ where: { userId } });
    await prisma.invoiceSequence.deleteMany({ where: { userId } });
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

  it("refuses an edit made while the email is going out", async () => {
    const invoice = await draft();
    let edit!: Response;
    sendTransactionalEmail.mockImplementation(async () => {
      edit = await put(invoice.id, {
        expectedUpdatedAt: (await saved(invoice.id)).updatedAt,
        lineItems: [{ description: "Changed", quantity: 1, unitPrice: 99900 }],
      });
      return { data: { id: "mail_1" }, error: null };
    });

    expect((await send(invoice.id)).status).toBe(200);
    expect(edit.status).toBe(409);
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

  it.each([
    ["is refused", () => Promise.resolve({ data: null, error: { message: "no" } })],
    ["fails", () => Promise.reject(new Error("timed out"))],
  ])("goes back to a draft when the email %s, and keeps the link", async (_, answer) => {
    const invoice = await draft();
    sendTransactionalEmail.mockImplementation(answer);
    expect((await send(invoice.id)).status).toBe(503);
    const after = await saved(invoice.id);
    expect(after).toMatchObject({ status: "DRAFT", sentDate: null });
    expect(after.publicToken).toBeTruthy();
    expect(after.emails).toHaveLength(0);
  });

  it("does not take back a view or a payment made before a late failure", async () => {
    const invoice = await draft();
    sendTransactionalEmail.mockImplementation(async () => {
      await prisma.invoice.update({ where: { id: invoice.id }, data: { status: "VIEWED" } });
      throw new Error("timed out");
    });
    await send(invoice.id);
    expect((await saved(invoice.id)).status).toBe("VIEWED");
  });

  it("answers sent when the email went but its history could not be saved", async () => {
    const invoice = await draft();
    const spy = vi.spyOn(prisma, "$transaction").mockRejectedValueOnce(new Error("db"));
    expect((await send(invoice.id)).status).toBe(200);
    spy.mockRestore();
    expect((await saved(invoice.id)).status).toBe("SENT");
  });
});
