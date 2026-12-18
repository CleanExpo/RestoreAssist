/**
 * Founder ruling 17/12/2026: each business sets how its clients pay. The row
 * belongs to the business owner, derived from the session, never from the
 * request; another business's row can never be read or written.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const getServerSession = vi.hoisted(() => vi.fn());
const getOrganizationOwner = vi.hoisted(() => vi.fn());
const canSeeMoney = vi.hoisted(() => vi.fn());
const findUnique = vi.hoisted(() => vi.fn());
const upsert = vi.hoisted(() => vi.fn());

vi.mock("next-auth", () => ({ getServerSession }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/organization-credits", () => ({ getOrganizationOwner }));
vi.mock("@/lib/auth/redact-money", () => ({
  assertMoneyViewer: async (s: { user?: { id?: string } } | null) => {
    if (!s?.user?.id) return { ok: false, status: 401, reason: "Unauthorized" };
    return (await canSeeMoney(s))
      ? { ok: true, data: true }
      : { ok: false, status: 403, reason: "Only an owner or manager can see prices" };
  },
}));
vi.mock("@/lib/prisma", () => ({
  prisma: { businessPaymentSettings: { findUnique, upsert } },
}));
vi.mock("@/lib/api-errors", () => ({
  apiError: (_r: unknown, o: { message: string; status: number }) =>
    new Response(JSON.stringify({ error: o.message }), { status: o.status }),
  fromException: () => new Response("{}", { status: 500 }),
}));

import { GET, PUT } from "../route";

const goodBody = {
  acceptedMethods: ["BANK_TRANSFER", "CASH"],
  bankAccountName: "Coastal Restorations Pty Ltd",
  bankBsb: "064-000",
  bankAccountNumber: "12345678",
};

function put(body: unknown): NextRequest {
  return new NextRequest("http://localhost/api/invoices/payment-settings", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  canSeeMoney.mockResolvedValue(true);
  upsert.mockImplementation(async (args: { update: unknown }) => args.update);
});

describe("payment settings scope", () => {
  it("writes the caller's own business row even when the body names another", async () => {
    getServerSession.mockResolvedValue({ user: { id: "owner_a" } });
    getOrganizationOwner.mockResolvedValue("owner_a");

    const res = await PUT(put({ ...goodBody, userId: "owner_b", id: "row_b" }));

    expect(res.status).toBe(200);
    const args = upsert.mock.calls[0][0];
    expect(args.where).toEqual({ userId: "owner_a" });
    expect(args.create.userId).toBe("owner_a");
    expect(JSON.stringify(args)).not.toContain("owner_b");
    expect(JSON.stringify(args)).not.toContain("row_b");
  });

  it("refuses a manager changing the owner's settings", async () => {
    getServerSession.mockResolvedValue({ user: { id: "manager_a" } });
    getOrganizationOwner.mockResolvedValue("owner_a");

    const res = await PUT(put(goodBody));

    expect(res.status).toBe(403);
    expect(upsert).not.toHaveBeenCalled();
  });

  it("reads only the caller's own business row", async () => {
    getServerSession.mockResolvedValue({ user: { id: "manager_a" } });
    getOrganizationOwner.mockResolvedValue("owner_a");
    findUnique.mockResolvedValue(null);

    const res = await GET(new NextRequest("http://localhost/api/invoices/payment-settings?userId=owner_b"));

    expect(res.status).toBe(200);
    expect(findUnique.mock.calls[0][0].where).toEqual({ userId: "owner_a" });
    expect((await res.json()).data.canEdit).toBe(false);
  });

  it("refuses a technician, who may not see money", async () => {
    getServerSession.mockResolvedValue({ user: { id: "tech_a" } });
    canSeeMoney.mockResolvedValue(false);

    expect((await GET(new NextRequest("http://localhost/x"))).status).toBe(403);
    expect((await PUT(put(goodBody))).status).toBe(403);
    expect(findUnique).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
  });

  it("answers 401 with no session", async () => {
    getServerSession.mockResolvedValue(null);
    expect((await PUT(put(goodBody))).status).toBe(401);
  });
});

describe("payment settings validation", () => {
  beforeEach(() => {
    getServerSession.mockResolvedValue({ user: { id: "owner_a" } });
    getOrganizationOwner.mockResolvedValue("owner_a");
  });

  it("stores a BSB as six digits", async () => {
    await PUT(put(goodBody));
    expect(upsert.mock.calls[0][0].update.bankBsb).toBe("064000");
  });

  it("rejects bank transfer with nowhere to pay", async () => {
    const res = await PUT(put({ acceptedMethods: ["BANK_TRANSFER"] }));
    expect(res.status).toBe(400);
    expect(upsert).not.toHaveBeenCalled();
  });

  it("rejects online card and accounting methods, which are not set by hand", async () => {
    expect((await PUT(put({ acceptedMethods: ["STRIPE"] }))).status).toBe(400);
    expect((await PUT(put({ acceptedMethods: ["EXTERNAL"] }))).status).toBe(400);
  });

  it("rejects an empty choice", async () => {
    expect((await PUT(put({ acceptedMethods: [] }))).status).toBe(400);
  });
});

describe("payment reminders switch", () => {
  beforeEach(() => {
    getServerSession.mockResolvedValue({ user: { id: "owner_a" } });
    getOrganizationOwner.mockResolvedValue("owner_a");
  });

  it("is off unless the owner turns it on", async () => {
    await PUT(put(goodBody));
    expect(upsert.mock.calls[0][0].update.remindersEnabled).toBe(false);
  });

  it("turns on only for a literal true", async () => {
    await PUT(put({ ...goodBody, remindersEnabled: "yes" }));
    expect(upsert.mock.calls[0][0].update.remindersEnabled).toBe(false);
    await PUT(put({ ...goodBody, remindersEnabled: true }));
    expect(upsert.mock.calls[1][0].update.remindersEnabled).toBe(true);
  });
});

describe("sending payments to Xero", () => {
  beforeEach(() => {
    getServerSession.mockResolvedValue({ user: { id: "owner_a" } });
    getOrganizationOwner.mockResolvedValue("owner_a");
  });

  it("needs a Xero bank account code", async () => {
    expect((await PUT(put({ ...goodBody, pushPaymentsToXero: true }))).status).toBe(400);
  });

  it("starts from the moment it is switched on, so older payments are never sent", async () => {
    findUnique.mockResolvedValue({ pushPaymentsToXero: false, pushPaymentsFrom: null });
    const before = Date.now();
    await PUT(put({ ...goodBody, pushPaymentsToXero: true, xeroPaymentAccountCode: "090" }));
    const from = upsert.mock.calls[0][0].update.pushPaymentsFrom as Date;
    expect(from.getTime()).toBeGreaterThanOrEqual(before);
  });

  it("keeps the original start when saved again while on", async () => {
    const start = new Date("2026-12-17T00:00:00Z");
    findUnique.mockResolvedValue({ pushPaymentsToXero: true, pushPaymentsFrom: start });
    await PUT(put({ ...goodBody, pushPaymentsToXero: true, xeroPaymentAccountCode: "090" }));
    expect(upsert.mock.calls[0][0].update.pushPaymentsFrom).toEqual(start);
  });

  it("clears the start when switched off", async () => {
    findUnique.mockResolvedValue({ pushPaymentsToXero: true, pushPaymentsFrom: new Date() });
    await PUT(put(goodBody));
    expect(upsert.mock.calls[0][0].update.pushPaymentsFrom).toBeNull();
  });
});
