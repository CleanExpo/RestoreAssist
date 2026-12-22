import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// The token check and the price rule run for real, against these rows.
const { getServerSession } = vi.hoisted(() => {
  process.env.PORTAL_SECRET = "test-portal-secret-at-least-32-chars";
  return { getServerSession: vi.fn() };
});
vi.mock("next-auth", () => ({ getServerSession: () => getServerSession() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: vi.fn(async () => null) }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    clientPortalAccount: { findUnique: vi.fn(), findFirst: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    inspection: { findUnique: vi.fn(), findFirst: vi.fn() },
    invoice: { findMany: vi.fn() },
    user: { findUnique: vi.fn() },
  },
}));
const { lookup } = vi.hoisted(() => ({ lookup: vi.fn() }));
vi.mock("@/lib/portal/lookup-portal-account", () => ({
  lookupPortalAccount: (token: string) => lookup(token),
}));

import { prisma } from "@/lib/prisma";
import { GET } from "../route";

const p = prisma as unknown as Record<string, Record<string, ReturnType<typeof vi.fn>>>;
/** The token client-portal-link creates: 32 random bytes, not a signed token. */
const CURRENT_TOKEN = "k".repeat(43);
const call = (token = CURRENT_TOKEN) =>
  GET(new NextRequest(`http://localhost/api/portal/${token}/invoices`), {
    params: Promise.resolve({ token }),
  });
const future = new Date(Date.now() + 86_400_000);
const invoice = {
  customerEmail: "home@example.test",
  invoiceNumber: "INV-1",
  amountDue: 110_000,
  currency: "AUD",
  publicToken: "a".repeat(43),
  publicTokenExpiresAt: future,
};
const member = (over: Record<string, unknown>) => ({
  role: "USER",
  organizationId: "org_1",
  organizationLeftAt: null,
  organizationLeftId: null,
  organization: { ownerId: "owner_1" },
  ...over,
});

beforeEach(() => {
  vi.resetAllMocks();
  getServerSession.mockResolvedValue(null);
  lookup.mockImplementation(async (token: string) =>
    token === CURRENT_TOKEN
      ? { id: "acc_1", clientId: "c_1", inspectionId: "insp_1", accessMode: "READ_ONLY" }
      : null,
  );
  p.inspection.findFirst.mockResolvedValue({ id: "insp_1" });
  p.inspection.findUnique.mockResolvedValue({
    report: { id: "rep_1", client: { email: "Home@example.test" } },
  });
  p.invoice.findMany.mockResolvedValue([invoice]);
});

describe("GET /api/portal/[token]/invoices", () => {
  it("accepts the link clients are sent today and lists only owing invoices", async () => {
    p.invoice.findMany.mockResolvedValue([
      invoice,
      { ...invoice, invoiceNumber: "INV-2", publicTokenExpiresAt: new Date(Date.now() - 1000) },
    ]);
    const res = await call();
    expect(res.status).toBe(200);
    expect((await res.json()).invoices).toEqual([
      {
        invoiceNumber: "INV-1",
        amountDue: 110_000,
        currency: "AUD",
        payPath: `/invoices/public/${"a".repeat(43)}`,
      },
    ]);
    const args = p.invoice.findMany.mock.calls[0][0];
    expect(args.where.reportId).toBe("rep_1");
    expect(args.where.amountDue).toEqual({ gt: 0 });
    expect([...args.where.status.in].sort()).toEqual(["OVERDUE", "PARTIALLY_PAID", "SENT", "VIEWED"]);
    expect(args.take).toBeGreaterThan(0);
  });

  // One job can be billed to several payers: the insurer, and the homeowner's excess.
  it("never lists an invoice addressed to someone else on the same job", async () => {
    p.invoice.findMany.mockResolvedValue([
      { ...invoice, invoiceNumber: "INV-INSURER", customerEmail: "claims@insurer.test" },
      invoice,
      // The database match treats "_" as any character, so the route checks again.
      { ...invoice, invoiceNumber: "INV-NEAR", customerEmail: "homeXexample.test" },
    ]);
    const listed = (await (await call()).json()).invoices;
    expect(listed.map((i: { invoiceNumber: string }) => i.invoiceNumber)).toEqual(["INV-1"]);
    expect(p.invoice.findMany.mock.calls[0][0].where.customerEmail).toEqual({
      equals: "Home@example.test",
      mode: "insensitive",
    });
  });

  it.each([null, "", "  "])("lists nothing when the client has no email (%j)", async (email) => {
    p.inspection.findUnique.mockResolvedValue({ report: { id: "rep_1", client: { email } } });
    expect((await (await call()).json()).invoices).toEqual([]);
    expect(p.invoice.findMany).not.toHaveBeenCalled();
  });

  it("returns 401 for an unknown token without reading invoices", async () => {
    expect((await call("not-a-token")).status).toBe(401);
    expect(p.invoice.findMany).not.toHaveBeenCalled();
  });

  it("returns an empty list when the link is good but the job is not ready", async () => {
    p.inspection.findFirst.mockResolvedValue(null);
    const res = await call();
    expect(res.status).toBe(200);
    expect((await res.json()).invoices).toEqual([]);
    expect(p.invoice.findMany).not.toHaveBeenCalled();
  });

  it("returns an empty list when the job has no report yet", async () => {
    p.inspection.findUnique.mockResolvedValueOnce({ report: null });
    expect((await (await call()).json()).invoices).toEqual([]);
  });

  // D-023, founder ruling 22/11/2026: a link opened by a signed-in technician
  // shows no price.
  it("shows a signed-in technician no amount, and reads no invoice", async () => {
    getServerSession.mockResolvedValue({ user: { id: "tech_1" } });
    p.user.findUnique.mockResolvedValue(member({}));
    const res = await call();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ invoices: [] });
    expect(p.invoice.findMany).not.toHaveBeenCalled();
  });

  it.each([
    ["a manager", { user: { id: "mgr_1" } }, member({ role: "MANAGER" })],
    ["the owner, whatever their role", { user: { id: "owner_1" } }, member({})],
    ["a signed-in client, who is not staff", { user: { id: "cu_1", userType: "client" } }, null],
  ])("shows the amount to %s", async (_who, session, row) => {
    getServerSession.mockResolvedValue(session);
    p.user.findUnique.mockResolvedValue(row);
    expect((await (await call()).json()).invoices).toHaveLength(1);
  });
});
