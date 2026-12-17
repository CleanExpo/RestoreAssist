import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const { verify } = vi.hoisted(() => ({ verify: vi.fn() }));
vi.mock("@/lib/portal-token", () => ({ verifyPortalToken: (...a: unknown[]) => verify(...a) }));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: vi.fn(async () => null) }));
vi.mock("@/lib/prisma", () => ({
  prisma: { inspection: { findUnique: vi.fn() }, invoice: { findMany: vi.fn() } },
}));

import { prisma } from "@/lib/prisma";
import { GET } from "../route";

const p = prisma as unknown as {
  inspection: { findUnique: ReturnType<typeof vi.fn> };
  invoice: { findMany: ReturnType<typeof vi.fn> };
};
const call = () =>
  GET(new NextRequest("http://localhost/api/portal/tok/invoices"), { params: Promise.resolve({ token: "tok" }) });
const future = new Date(Date.now() + 86_400_000);

beforeEach(() => {
  vi.clearAllMocks();
  verify.mockReturnValue({ inspectionId: "insp_1" });
  p.inspection.findUnique.mockResolvedValue({ report: { id: "rep_1" } });
});

describe("GET /api/portal/[token]/invoices", () => {
  it("lists only owing invoices on this job, bounded, with a pay link and nothing else", async () => {
    p.invoice.findMany.mockResolvedValue([
      { invoiceNumber: "INV-1", amountDue: 110_000, currency: "AUD", publicToken: "a".repeat(43), publicTokenExpiresAt: future },
      { invoiceNumber: "INV-2", amountDue: 5_000, currency: "AUD", publicToken: "b".repeat(43), publicTokenExpiresAt: new Date(Date.now() - 1000) },
    ]);
    const res = await call();
    const body = await res.json();
    expect(body.invoices).toEqual([
      { invoiceNumber: "INV-1", amountDue: 110_000, currency: "AUD", payPath: `/invoices/public/${"a".repeat(43)}` },
    ]);
    const args = p.invoice.findMany.mock.calls[0][0];
    expect(args.where.reportId).toBe("rep_1");
    expect(args.where.amountDue).toEqual({ gt: 0 });
    expect(args.where.status.in).not.toContain("DRAFT");
    expect(args.take).toBeGreaterThan(0);
  });

  it("returns 401 for an invalid portal token without reading invoices", async () => {
    verify.mockReturnValueOnce(null);
    expect((await call()).status).toBe(401);
    expect(p.invoice.findMany).not.toHaveBeenCalled();
  });

  it("returns an empty list when the job has no report yet", async () => {
    p.inspection.findUnique.mockResolvedValueOnce({ report: null });
    expect((await (await call()).json()).invoices).toEqual([]);
  });
});
