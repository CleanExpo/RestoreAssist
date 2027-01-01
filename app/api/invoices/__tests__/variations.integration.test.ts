/**
 * Making, listing and editing an invoice's variations on real Postgres, through
 * the real handlers. Only the session is a stand-in.
 *
 * Runs only when DATABASE_URL is set (`npm run test:db`).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const getServerSession = vi.fn();
vi.mock("next-auth", () => ({ getServerSession: (...a: unknown[]) => getServerSession(...a) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));

import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { PUT } from "../[id]/route";
import { GET, POST } from "../[id]/variations/route";

const S = `inv-var-${Date.now().toString(36)}`;
let userId = "";
let original: Awaited<ReturnType<typeof makeOriginal>>;

const makeOriginal = () =>
  prisma.invoice.create({
    data: {
      userId,
      invoiceNumber: `${S}-${crypto.randomUUID()}`,
      status: "SENT",
      customerName: "Mock Customer",
      customerEmail: "mock@example.test",
      dueDate: new Date("2027-05-01T00:00:00Z"),
      subtotalExGST: 1000,
      gstAmount: 100,
      totalIncGST: 1100,
      amountDue: 1100,
      lineItems: {
        create: [{ description: "Drying", quantity: 1, unitPrice: 1000, subtotal: 1000, gstRate: 10, gstAmount: 100, total: 1100 }],
      },
    },
  });

const at = (id: string, query = "") => new NextRequest(`http://localhost/api/invoices/${id}/variations${query}`);
const post = (over: object = {}, key: string | null = crypto.randomUUID()) =>
  POST(
    new NextRequest(at(original.id).url, {
      method: "POST",
      headers: { "content-type": "application/json", ...(key && { "Idempotency-Key": key }) },
      body: JSON.stringify({
        lineItems: [{ description: "Extra room", quantity: 1, unitPrice: 50 }],
        expectedUpdatedAt: original.updatedAt,
        ...over,
      }),
    }),
    { params: Promise.resolve({ id: original.id }) },
  );
/** Sends one that has read the original and then waits for it, held by `hold`. */
const postWhile = (
  hold: (tx: Prisma.TransactionClient) => Promise<unknown>,
  key = crypto.randomUUID(),
  meanwhile = async () => {},
) =>
  prisma.$transaction(async (tx) => {
    await hold(tx);
    const sent = post({}, key);
    await vi.waitFor(async () => {
      expect(
        await tx.$queryRaw<unknown[]>`SELECT "pid" FROM pg_locks WHERE NOT "granted" AND pg_backend_pid() = ANY(pg_blocking_pids("pid"))`,
      ).not.toHaveLength(0);
    }, 4_000);
    await meanwhile();
    return { sent };
  }).then(({ sent }) => sent);
const count = () => prisma.invoice.count({ where: { originalInvoiceId: original.id } });

describe.skipIf(!process.env.DATABASE_URL)("an invoice's variations", () => {
  beforeAll(async () => {
    const user = await prisma.user.create({
      data: { email: `${S}@test.local`, role: "ADMIN", subscriptionStatus: "TRIAL" },
    });
    userId = user.id;
    const org = await prisma.organization.create({
      data: { name: S, ownerId: userId, country: "AU", timezone: "Australia/Brisbane" },
    });
    await prisma.user.update({ where: { id: userId }, data: { organizationId: org.id } });
  });
  beforeEach(async () => {
    getServerSession.mockResolvedValue({ user: { id: userId } });
    original = await makeOriginal();
  });
  afterAll(async () => {
    await prisma.idempotencyRecord.deleteMany({ where: { scope: userId } });
    await prisma.invoice.deleteMany({ where: { userId, originalInvoiceId: { not: null } } });
    await prisma.invoice.deleteMany({ where: { userId } });
    await prisma.invoiceSequence.deleteMany({ where: { userId } });
    await prisma.user.update({ where: { id: userId }, data: { organizationId: null } });
    await prisma.organization.deleteMany({ where: { ownerId: userId } });
    await prisma.user.delete({ where: { id: userId } });
  });

  it("keeps the answer with the variation, so a lost one is given again and not made again", async () => {
    const key = crypto.randomUUID();
    const first = (await (await post({}, key)).json()).variation;
    // What the handler commits is all there is when its answer never gets out.
    const record = await prisma.idempotencyRecord.findFirstOrThrow({ where: { scope: userId, key } });
    expect(record).toMatchObject({ status: "COMPLETE", responseStatus: 201 });
    expect(record.expiresAt.getTime()).toBeGreaterThan(Date.now() + 3_600_000);
    expect(record.updatedAt.getTime() - new Date(first.createdAt).getTime()).toBeLessThan(5_000);
    const again = await post({}, key);
    expect(again.headers.get("Idempotent-Replayed")).toBe("true");
    expect((await again.json()).variation.id).toBe(first.id);
    expect(await count()).toBe(1);
    // It goes only to someone who can still open it.
    await prisma.invoice.delete({ where: { id: first.id } });
    expect((await post({}, key)).status).toBe(404);
  });

  it("makes nothing when the answer can't be kept with it", async () => {
    const key = crypto.randomUUID();
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await postWhile((tx) => tx.$queryRaw`SELECT "id" FROM "Invoice" WHERE "id" = ${original.id} FOR UPDATE`, key, async () => {
      // Another request has taken the key over by now.
      await prisma.idempotencyRecord.updateMany({ where: { scope: userId, key }, data: { expiresAt: new Date(0) } });
    });
    spy.mockRestore();
    expect(res.status).toBe(500);
    expect(await count()).toBe(0);
  });

  it.each([
    ["without a key", {}, null, 409],
    ["without saying what was on screen", { expectedUpdatedAt: undefined }, "k", 409],
    ["of an original that has changed since", { expectedUpdatedAt: "2026-01-01T00:00:00.000Z" }, "k", 412],
  ])("makes none %s", async (_name, over, key, status) => {
    expect((await post(over, key && crypto.randomUUID())).status).toBe(status);
    expect(await count()).toBe(0);
  });

  it("makes none when the original changes as it is being made", async () => {
    const res = await postWhile((tx) =>
      tx.invoice.update({ where: { id: original.id }, data: { customerName: "Somebody Else" } }),
    );
    expect(res.status).toBe(412);
    expect(await count()).toBe(0);
  });

  it("gives every one of them once, a page at a time", async () => {
    const same = new Date("2027-01-01T00:00:00Z");
    await prisma.invoice.createMany({
      data: Array.from({ length: 203 }, (_, i) => ({
        userId,
        originalInvoiceId: original.id,
        invoiceNumber: `${S}-page-${i}`,
        customerName: "Mock Customer",
        customerEmail: "mock@example.test",
        dueDate: same,
        createdAt: same,
        subtotalExGST: 1,
        gstAmount: 0,
        totalIncGST: 1,
        amountDue: 1,
      })),
    });
    const params = { params: Promise.resolve({ id: original.id }) };
    const first = await (await GET(at(original.id), params)).json();
    expect(first.variations).toHaveLength(200);
    expect(first).toMatchObject({ original: { id: original.id }, timeZone: "Australia/Brisbane" });
    const last = await (await GET(at(original.id, `?after=${encodeURIComponent(first.next)}`), params)).json();
    expect(last.next).toBeNull();
    expect(new Set([...first.variations, ...last.variations].map(({ id }: { id: string }) => id)).size).toBe(203);
    expect((await GET(at(original.id, "?after=nowhere"), params)).status).toBe(400);
  });

  it("saves a reduction that was opened to edit", async () => {
    const made = (await (await post({ lineItems: [{ description: "Less drying", quantity: 1, unitPrice: -50 }] })).json()).variation;
    expect(made.totalIncGST).toBe(-5500);
    const line = { id: made.lineItems[0].id, description: "Less drying", quantity: 1, gstRate: 10 };
    const put = (id: string, body: object) =>
      PUT(
        new NextRequest(`http://localhost/api/invoices/${id}`, { method: "PUT", body: JSON.stringify(body) }),
        { params: Promise.resolve({ id }) },
      );
    const res = await put(made.id, { expectedUpdatedAt: made.updatedAt, lineItems: [{ ...line, unitPrice: -6000 }] });
    expect(res.status).toBe(200);
    expect((await res.json()).invoice).toMatchObject({ totalIncGST: -6600, amountDue: -6600 });

    // An invoice of its own can't be less than nothing.
    const draft = await prisma.invoice.update({ where: { id: original.id }, data: { status: "DRAFT" } });
    const lineItems = [{ description: "Less drying", quantity: 1, gstRate: 10, unitPrice: -6000 }];
    expect((await put(draft.id, { expectedUpdatedAt: draft.updatedAt, lineItems })).status).toBe(400);
  });
});
