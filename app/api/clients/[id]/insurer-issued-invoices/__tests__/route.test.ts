import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const getServerSession = vi.fn();
vi.mock("next-auth", () => ({ getServerSession: (...a: unknown[]) => getServerSession(...a) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
const assertMoneyViewer = vi.fn();
vi.mock("@/lib/auth/redact-money", () => ({ assertMoneyViewer: (...a: unknown[]) => assertMoneyViewer(...a) }));
vi.mock("@/lib/gst/resolve-user-gst", () => ({
  resolveUserGstTreatment: vi.fn().mockResolvedValue({ country: "AU" }),
}));
vi.mock("@prisma/client", () => ({
  Prisma: { PrismaClientKnownRequestError: class extends Error { code = "P2002"; } },
}));
const clientFindFirst = vi.fn();
const reportFindFirst = vi.fn();
const invoiceFindFirst = vi.fn();
const rctiCreate = vi.fn();
const rctiFindMany = vi.fn();
const rctiCount = vi.fn();
vi.mock("@/lib/prisma", () => ({
  prisma: {
    client: { findFirst: (...a: unknown[]) => clientFindFirst(...a) },
    report: { findFirst: (...a: unknown[]) => reportFindFirst(...a) },
    invoice: { findFirst: (...a: unknown[]) => invoiceFindFirst(...a) },
    insurerIssuedInvoice: {
      create: (...a: unknown[]) => rctiCreate(...a),
      findMany: (...a: unknown[]) => rctiFindMany(...a),
      count: (...a: unknown[]) => rctiCount(...a),
    },
  },
}));
vi.mock("@/lib/api-errors", () => ({
  apiError: (_r: unknown, o: { message: string; status: number }) =>
    new Response(JSON.stringify({ error: o.message }), { status: o.status }),
  fromException: () => new Response("{}", { status: 500 }),
}));

import { GET, POST } from "../route";

const params = { params: Promise.resolve({ id: "cli_ins" }) };
const post = (body: unknown) =>
  POST(new NextRequest("http://localhost/x", { method: "POST", body: JSON.stringify(body) }), params);
const VALID = { rctiNumber: "RCTI-77", issueDate: "2026-12-10", subtotalExGST: 100000 };

beforeEach(() => {
  vi.clearAllMocks();
  getServerSession.mockResolvedValue({ user: { id: "owner_a" } });
  assertMoneyViewer.mockResolvedValue({ ok: true, data: true });
  clientFindFirst.mockResolvedValue({ id: "cli_ins", name: "Acme Insurance", clientKind: "INSURER" });
  reportFindFirst.mockResolvedValue({ id: "rep_1" });
  invoiceFindFirst.mockResolvedValue(null);
  rctiCreate.mockResolvedValue({ id: "r1", rctiNumber: "RCTI-77", totalIncGST: 110000 });
  rctiFindMany.mockResolvedValue([]);
  rctiCount.mockResolvedValue(101);
});

describe("insurer-issued invoices", () => {
  it("records an insurer's invoice, working out GST at the business's rate", async () => {
    const res = await post(VALID);
    expect(res.status).toBe(201);
    expect(rctiCreate.mock.calls[0][0].data).toMatchObject({
      userId: "owner_a",
      clientId: "cli_ins",
      insurerName: "Acme Insurance",
      rctiNumber: "RCTI-77",
      subtotalExGST: 100000,
      gstAmount: 10000,
      totalIncGST: 110000,
    });
  });

  it("only looks up the caller's own client; another account's client is not found", async () => {
    clientFindFirst.mockResolvedValue(null);
    const res = await post(VALID);
    expect(res.status).toBe(404);
    expect(clientFindFirst.mock.calls[0][0].where).toEqual({ id: "cli_ins", userId: "owner_a" });
    expect(rctiCreate).not.toHaveBeenCalled();
  });

  it("is only offered for a client set up as an insurer", async () => {
    clientFindFirst.mockResolvedValue({ id: "cli_ins", clientKind: "PRIVATE" });
    expect((await post(VALID)).status).toBe(409);
    expect(rctiCreate).not.toHaveBeenCalled();
  });

  it("warns when the restorer already issued their own tax invoice for the job", async () => {
    invoiceFindFirst.mockResolvedValue({ invoiceNumber: "RA-2026-0004" });
    const res = await post({ ...VALID, reportId: "rep_1" });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toContain("RA-2026-0004");
    expect(rctiCreate).not.toHaveBeenCalled();
  });

  it("records it anyway when the restorer says why", async () => {
    invoiceFindFirst.mockResolvedValue({ invoiceNumber: "RA-2026-0004" });
    const res = await post({ ...VALID, reportId: "rep_1", overrideReason: "Ours was credited on 12/12" });
    expect(res.status).toBe(201);
    expect(rctiCreate.mock.calls[0][0].data.overrideReason).toBe("Ours was credited on 12/12");
  });

  it("a job from another account is not found", async () => {
    reportFindFirst.mockResolvedValue(null);
    expect((await post({ ...VALID, reportId: "rep_other" })).status).toBe(404);
    expect(reportFindFirst.mock.calls[0][0].where).toEqual({ id: "rep_other", userId: "owner_a" });
  });

  it("technicians are refused before any read", async () => {
    assertMoneyViewer.mockResolvedValue({ ok: false, status: 403, reason: "no" });
    expect((await post(VALID)).status).toBe(403);
    expect(clientFindFirst).not.toHaveBeenCalled();
  });

  it("rejects bad amounts and a missing number", async () => {
    expect((await post({ ...VALID, subtotalExGST: -1 })).status).toBe(400);
    expect((await post({ ...VALID, subtotalExGST: 10.5 })).status).toBe(400);
    expect((await post({ ...VALID, rctiNumber: " " })).status).toBe(400);
  });

  it("lists this client's insurer invoices, bounded, with how many there are", async () => {
    const res = await GET(new NextRequest("http://localhost/x"), params);
    expect(res.status).toBe(200);
    expect(rctiFindMany.mock.calls[0][0]).toMatchObject({
      where: { userId: "owner_a", clientId: "cli_ins" },
      take: 100,
    });
    expect(rctiCount).toHaveBeenCalledWith({ where: { userId: "owner_a", clientId: "cli_ins" } });
    expect((await res.json()).data.total).toBe(101);
  });
});
