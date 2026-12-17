import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const getServerSession = vi.fn();
vi.mock("next-auth", () => ({ getServerSession: (...a: unknown[]) => getServerSession(...a) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
const assertMoneyViewer = vi.fn();
vi.mock("@/lib/auth/redact-money", () => ({
  assertMoneyViewer: (...a: unknown[]) => assertMoneyViewer(...a),
}));
const resolveInvoiceReach = vi.fn();
vi.mock("@/lib/auth/assert-tenancy", () => ({
  resolveInvoiceReach: (...a: unknown[]) => resolveInvoiceReach(...a),
}));
const invoiceFindMany = vi.fn();
vi.mock("@/lib/prisma", () => ({
  prisma: { invoice: { findMany: (...a: unknown[]) => invoiceFindMany(...a) } },
}));
vi.mock("@/lib/api-errors", () => ({
  apiError: (_r: unknown, o: { message: string; status: number }) =>
    new Response(JSON.stringify({ error: o.message }), { status: o.status }),
  fromException: () => new Response("{}", { status: 500 }),
}));

import { GET, BY_CLIENT_READ_CAP } from "../route";

const req = () => new NextRequest("http://localhost/api/invoices/payments/by-client");
const BUSINESS_A = { OR: [{ userId: "owner_a" }, { workspaceId: "ws_a" }] };

beforeEach(() => {
  vi.clearAllMocks();
  getServerSession.mockResolvedValue({ user: { id: "owner_a" } });
  assertMoneyViewer.mockResolvedValue({ ok: true, data: true });
  resolveInvoiceReach.mockResolvedValue({ ok: true, data: BUSINESS_A });
  invoiceFindMany.mockResolvedValue([]);
});

describe("GET /api/invoices/payments/by-client", () => {
  it("401 without a session, before any read", async () => {
    getServerSession.mockResolvedValue(null);
    expect((await GET(req())).status).toBe(401);
    expect(invoiceFindMany).not.toHaveBeenCalled();
  });

  it("403 for a caller who may not see money, before any read", async () => {
    assertMoneyViewer.mockResolvedValue({ ok: false, status: 403, reason: "no" });
    expect((await GET(req())).status).toBe(403);
    expect(invoiceFindMany).not.toHaveBeenCalled();
  });

  it("only ever reads the caller's own business's invoices, bounded", async () => {
    await GET(req());
    expect(invoiceFindMany).toHaveBeenCalledTimes(2);
    for (const [args] of invoiceFindMany.mock.calls) {
      expect(args.where.AND[0]).toEqual(BUSINESS_A);
      expect(args.take).toBe(BY_CLIENT_READ_CAP);
    }
  });

  it("refuses when the caller has no business reach", async () => {
    resolveInvoiceReach.mockResolvedValue({ ok: false, status: 403, reason: "no reach" });
    expect((await GET(req())).status).toBe(403);
    expect(invoiceFindMany).not.toHaveBeenCalled();
  });

  it("groups by client and client type", async () => {
    invoiceFindMany
      .mockResolvedValueOnce([
        {
          status: "PAID",
          invoiceDate: new Date("2026-11-01T00:00:00Z"),
          sentDate: null,
          dueDate: new Date("2026-12-01T00:00:00Z"),
          paidDate: new Date("2026-11-21T00:00:00Z"),
          amountDue: 0,
          clientId: "c1",
          clientNameSnapshot: null,
          client: { name: "Jo", company: null, clientKind: "PRIVATE" },
        },
      ])
      .mockResolvedValueOnce([]);
    const body = await (await GET(req())).json();
    expect(body.clients[0]).toMatchObject({ client: "Jo", clientType: "PRIVATE", averageDaysToPay: 20 });
    expect(body.clientTypes[0]).toMatchObject({ clientType: "PRIVATE", clients: 1 });
    expect(body.truncated).toBe(false);
  });
});
