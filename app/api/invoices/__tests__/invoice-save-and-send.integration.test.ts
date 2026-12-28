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
/** Sends what is saved now, unless told what the sender was looking at. */
const send = async (id: string, expectedUpdatedAt?: string | null) => {
  const shown =
    expectedUpdatedAt === undefined
      ? (await prisma.invoice.findUniqueOrThrow({ where: { id } })).updatedAt.toISOString()
      : expectedUpdatedAt;
  return SEND(json("POST", `/${id}/send`, { expectedUpdatedAt: shown }), {
    params: Promise.resolve({ id }),
  });
};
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
    let edit!: Promise<Response>;
    sendTransactionalEmail.mockImplementation(async () => {
      // Until the email is accepted, everyone else still sees a draft with no
      // link, which is also what a server that stops here leaves behind.
      const now = await saved(invoice.id);
      expect(now).toMatchObject({ status: "DRAFT", sentDate: null, publicToken: null });
      // Waits for the send, so it is not awaited here.
      edit = put(invoice.id, {
        expectedUpdatedAt: now.updatedAt,
        lineItems: [{ description: "Changed", quantity: 1, unitPrice: 99900 }],
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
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

  it.each([
    ["is refused", () => Promise.resolve({ data: null, error: { message: "no" } })],
    ["fails", () => Promise.reject(new Error("timed out"))],
  ])("stays a draft with no link when the email %s", async (_, answer) => {
    const invoice = await draft();
    sendTransactionalEmail.mockImplementation(answer);
    expect((await send(invoice.id)).status).toBe(503);
    const after = await saved(invoice.id);
    expect(after).toMatchObject({ status: "DRAFT", sentDate: null, publicToken: null });
    expect(await prisma.invoiceEmail.count({ where: { invoiceId: invoice.id } })).toBe(0);
    expect(after.emails).toHaveLength(0);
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

  it("sends nothing when saving was too slow to finish after the email", async () => {
    const invoice = await draft();
    let sent!: ReturnType<typeof send>;
    await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "Invoice" WHERE "id" = ${invoice.id} FOR UPDATE`;
        sent = send(invoice.id);
        // Its time to save starts when it begins to save, not when it is asked.
        await vi.waitFor(
          async () =>
            expect(
              await tx.$queryRaw`SELECT "pid" FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids("pid"))`,
            ).not.toHaveLength(0),
          { timeout: 5_000 },
        );
        await new Promise((resolve) => setTimeout(resolve, 5_600));
      },
      { timeout: 15_000 },
    );
    expect((await sent).status).toBe(503);
    expect(sendTransactionalEmail).not.toHaveBeenCalled();
    expect(await saved(invoice.id)).toMatchObject({ status: "DRAFT", publicToken: null, emails: [] });
    // Nothing is left in the way of sending it again.
    expect((await send(invoice.id)).status).toBe(200);
  }, 30_000);

  it("answers sent, with its history, when the email's reference could not be saved", async () => {
    const invoice = await draft();
    const spy = vi.spyOn(prisma.invoiceEmail, "update").mockRejectedValue(new Error("db"));
    expect((await send(invoice.id)).status).toBe(200);
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
    expect((await saved(invoice.id)).status).toBe("SENT");
    expect(await prisma.invoiceEmail.count({ where: { invoiceId: invoice.id } })).toBe(1);
    expect(
      await prisma.invoiceAuditLog.count({ where: { invoiceId: invoice.id, action: "sent" } }),
    ).toBe(1);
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

  it("keeps the emailed link when the save is lost after the email has gone", async () => {
    const invoice = await draft();
    sendTransactionalEmail.mockImplementationOnce(async () => {
      // The connection holding this invoice drops, as in a database restart.
      const waiting = prisma.$transaction(
        (tx) => tx.$queryRaw`SELECT "id" FROM "Invoice" WHERE "id" = ${invoice.id} FOR UPDATE`,
        { timeout: 15_000 },
      );
      await vi.waitFor(async () => {
        const ended = await prisma.$queryRaw<unknown[]>`
          SELECT pg_terminate_backend(holder) FROM pg_stat_activity, unnest(pg_blocking_pids("pid")) AS holder
          WHERE "query" LIKE '%FROM "Invoice" WHERE "id" = $1 FOR UPDATE%'`;
        expect(ended).not.toHaveLength(0);
      });
      await waiting;
      return { data: { id: "mail_1" }, error: null };
    });
    expect((await send(invoice.id)).status).toBe(200);
    const after = await saved(invoice.id);
    expect(after.status).toBe("SENT");
    expect(after.emails).toHaveLength(1);
    const [email] = sendTransactionalEmail.mock.calls[0] as [{ html: string }];
    expect(email.html).toContain(after.publicToken);
  }, 30_000);
});
