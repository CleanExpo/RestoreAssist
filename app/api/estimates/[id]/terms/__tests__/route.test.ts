import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const getServerSession = vi.fn();
vi.mock("next-auth", () => ({ getServerSession: (...a: unknown[]) => getServerSession(...a) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
const assertMoneyViewer = vi.fn();
vi.mock("@/lib/auth/redact-money", () => ({
  assertMoneyViewer: (...a: unknown[]) => assertMoneyViewer(...a),
}));
const resolvePriceableReport = vi.fn();
vi.mock("@/lib/auth/assert-tenancy", () => ({
  resolvePriceableReport: (...a: unknown[]) => resolvePriceableReport(...a),
}));
const findUnique = vi.fn();
const updateMany = vi.fn();
vi.mock("@/lib/prisma", () => ({
  prisma: { estimate: { findUnique: (...a: unknown[]) => findUnique(...a), updateMany: (...a: unknown[]) => updateMany(...a) } },
}));
vi.mock("@/lib/api-errors", () => ({
  apiError: (_r: unknown, o: { message: string; status: number }) =>
    new Response(JSON.stringify({ error: o.message }), { status: o.status }),
  fromException: () => new Response("{}", { status: 500 }),
}));

import { PUT } from "../route";

const put = (body: unknown) =>
  PUT(new NextRequest("http://localhost/api/estimates/est_1/terms", { method: "PUT", body: JSON.stringify(body) }), {
    params: Promise.resolve({ id: "est_1" }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  getServerSession.mockResolvedValue({ user: { id: "owner_a" } });
  assertMoneyViewer.mockResolvedValue({ ok: true, data: true });
  findUnique.mockResolvedValue({ id: "est_1", userId: "owner_a", reportId: "rep_1", status: "DRAFT" });
  resolvePriceableReport.mockResolvedValue({ ok: true, data: { reportOwnerId: "owner_a" } });
  updateMany.mockResolvedValue({ count: 1 });
});

describe("PUT /api/estimates/[id]/terms", () => {
  it("saves a job's own terms", async () => {
    const res = await put({ termsType: "DEPOSIT", depositPercent: 30, netDays: 14 });
    expect(res.status).toBe(200);
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "est_1", userId: "owner_a" }),
        data: { termsType: "DEPOSIT", depositPercent: 30, netDays: 14, termsNote: null },
      }),
    );
  });

  it("blank terms drop the override", async () => {
    await put({ termsType: "" });
    expect(updateMany.mock.calls[0][0].data.termsType).toBeNull();
  });

  it("another business's quote is not found, and nothing is written", async () => {
    resolvePriceableReport.mockResolvedValue({ ok: false, status: 404, reason: "no" });
    const res = await put({ termsType: "UPFRONT" });
    expect(res.status).toBe(404);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("a quote owned by someone other than the report's owner is not found", async () => {
    findUnique.mockResolvedValue({ id: "est_1", userId: "owner_b", reportId: "rep_1", status: "DRAFT" });
    const res = await put({ termsType: "UPFRONT" });
    expect(res.status).toBe(404);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("a technician is refused before any read", async () => {
    assertMoneyViewer.mockResolvedValue({ ok: false, status: 403, reason: "no" });
    const res = await put({ termsType: "UPFRONT" });
    expect(res.status).toBe(403);
    expect(findUnique).not.toHaveBeenCalled();
  });

  it("an accepted quote keeps the terms the client said yes to", async () => {
    findUnique.mockResolvedValue({ id: "est_1", userId: "owner_a", reportId: "rep_1", status: "APPROVED" });
    const res = await put({ termsType: "UPFRONT" });
    expect(res.status).toBe(409);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("rejects invalid terms", async () => {
    const res = await put({ termsType: "DEPOSIT", depositPercent: 150 });
    expect(res.status).toBe(400);
  });
});
