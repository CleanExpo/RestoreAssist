/**
 * Gap sweep 17/12/2026, item 1 — suggested lines only for a caller who may see
 * money, on their own invoice, for a job they may invoice. Every other case is
 * an opaque refusal and reads no visits, units or prices.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const m = vi.hoisted(() => ({
  getServerSession: vi.fn(),
  assertMoneyViewer: vi.fn(),
  resolveInvoiceableJob: vi.fn(),
  invoiceFindFirst: vi.fn(),
  inspectionFindFirst: vi.fn(),
  loadBillableSuggestions: vi.fn(),
}));

vi.mock("next-auth", () => ({ getServerSession: m.getServerSession }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    invoice: { findFirst: m.invoiceFindFirst },
    inspection: { findFirst: m.inspectionFindFirst },
  },
}));
vi.mock("@/lib/auth/redact-money", () => ({ assertMoneyViewer: m.assertMoneyViewer }));
vi.mock("@/lib/auth/assert-tenancy", () => ({ resolveInvoiceableJob: m.resolveInvoiceableJob }));
vi.mock("@/lib/billable/load-suggestions", () => ({ loadBillableSuggestions: m.loadBillableSuggestions }));

import { GET } from "../route";

const req = () => new NextRequest("http://localhost/api/invoices/inv_1/billable-suggestions");
const ctx = { params: Promise.resolve({ id: "inv_1" }) };
const SUGGESTIONS = { lines: [{ key: "labour:weekday" }], skipped: [], unitsStillOnSite: 0 };

beforeEach(() => {
  vi.clearAllMocks();
  m.getServerSession.mockResolvedValue({ user: { id: "owner_a" } });
  m.assertMoneyViewer.mockResolvedValue({ ok: true, data: true });
  m.invoiceFindFirst.mockImplementation(async ({ where }: { where: { id: string; userId: string } }) =>
    where.userId === "owner_a" ? { id: "inv_1", reportId: "rep_1" } : null,
  );
  m.inspectionFindFirst.mockResolvedValue({ id: "insp_1" });
  m.resolveInvoiceableJob.mockResolvedValue({
    ok: true,
    data: { jobOwnerId: "owner_a", billingUserId: "owner_a", createdAt: new Date(), colleague: null },
  });
  m.loadBillableSuggestions.mockResolvedValue(SUGGESTIONS);
});

describe("GET /api/invoices/[id]/billable-suggestions", () => {
  it("returns suggestions priced under the billing account the job resolves to", async () => {
    const res = await GET(req(), ctx);
    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({ ...SUGGESTIONS, jobLinked: true });
    expect(m.loadBillableSuggestions).toHaveBeenCalledWith(
      expect.objectContaining({ inspectionId: "insp_1", billingUserId: "owner_a" }),
    );
  });

  it("another business's job behind the caller's invoice is refused, and nothing is read", async () => {
    // The invoice row is the caller's, but the job it links to is not one
    // they may invoice (another business, or work kept by a business they left).
    m.resolveInvoiceableJob.mockResolvedValue({ ok: false, status: 404, reason: "Inspection not found" });
    const res = await GET(req(), ctx);
    expect(res.status).toBe(404);
    expect(m.resolveInvoiceableJob).toHaveBeenCalledWith(expect.anything(), "insp_1");
    expect(m.loadBillableSuggestions).not.toHaveBeenCalled();
  });

  it("another user's invoice is a 404 that reads nothing further", async () => {
    m.getServerSession.mockResolvedValue({ user: { id: "owner_b" } });
    const res = await GET(req(), ctx);
    expect(res.status).toBe(404);
    expect(m.inspectionFindFirst).not.toHaveBeenCalled();
    expect(m.loadBillableSuggestions).not.toHaveBeenCalled();
  });

  it("a technician (no money view) is refused before any read", async () => {
    m.assertMoneyViewer.mockResolvedValue({ ok: false, status: 403, reason: "Only an owner or manager can see prices" });
    const res = await GET(req(), ctx);
    expect(res.status).toBe(403);
    expect(m.invoiceFindFirst).not.toHaveBeenCalled();
    expect(m.loadBillableSuggestions).not.toHaveBeenCalled();
  });

  it("an invoice with no linked job has nothing to suggest", async () => {
    m.invoiceFindFirst.mockResolvedValue({ id: "inv_1", reportId: null });
    const res = await GET(req(), ctx);
    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({ lines: [], jobLinked: false });
    expect(m.loadBillableSuggestions).not.toHaveBeenCalled();
  });
});
