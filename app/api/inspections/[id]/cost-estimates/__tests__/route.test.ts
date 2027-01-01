import { beforeEach, describe, expect, it, vi } from "vitest";

// RA-8494: the caller here may see money; the money rule is proven in
// technician-no-money.test.ts (see lib/auth/__mocks__/redact-money.ts).
vi.mock("@/lib/auth/own-records", () =>
  import("@/lib/auth/__tests__/helpers/own-records-current-member"),
);
vi.mock("@/lib/auth/redact-money");
import { NextRequest } from "next/server";

const mockGetServerSession = vi.fn();
const mockFindFirst = vi.fn();
const mockEstimateCosts = vi.fn();
const mockTransaction = vi.fn();
const mockResolveInspectionRates = vi.fn();
/** The job's selected work and its saved lines, as the transaction reads them. */
const mockScopeItems = vi.fn();
const mockSaved = vi.fn();
const tx = {
  $queryRaw: vi.fn(),
  scopeItem: { findMany: mockScopeItems },
  costEstimate: { deleteMany: vi.fn(), createMany: vi.fn(), findMany: mockSaved },
  inspection: { updateMany: vi.fn() },
  auditLog: { create: vi.fn() },
};

vi.mock("next-auth", () => ({
  getServerSession: (...a: unknown[]) => mockGetServerSession(...a),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/nir-cost-estimation", () => ({
  estimateCosts: (...a: unknown[]) => mockEstimateCosts(...a),
  resolveInspectionRates: (...a: unknown[]) => mockResolveInspectionRates(...a),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    inspection: { findFirst: (...a: unknown[]) => mockFindFirst(...a) },
    costEstimate: {
      findMany: vi.fn(),
    },
    $transaction: (...a: unknown[]) => mockTransaction(...a),
  },
}));

import { POST } from "../route";

const airMovers = {
  id: "s1", itemType: "install_air_movers", description: "Air movers", quantity: 2, unit: "day",
  specification: null, justification: null,
};

describe("cost-estimates POST", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetServerSession.mockResolvedValue({ user: { id: "u1" } });
    mockResolveInspectionRates.mockResolvedValue({ ok: true, rates: null });
    mockTransaction.mockImplementation((fn: (client: typeof tx) => unknown) => fn(tx));
  });

  it("rejects when no selected scope items", async () => {
    mockFindFirst.mockResolvedValue({
      id: "i1",
      status: "SCOPED",
      propertyPostcode: "4000",
    });
    mockScopeItems.mockResolvedValue([]);
    const req = new NextRequest(
      "http://localhost:3001/api/inspections/i1/cost-estimates",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ replace: true }),
      },
    );
    const res = await POST(req, { params: Promise.resolve({ id: "i1" }) });
    expect(res.status).toBe(400);
  });

  it("creates estimates from selected scope", async () => {
    mockFindFirst.mockResolvedValue({
      id: "i1",
      status: "SCOPED",
      propertyPostcode: "4000",
    });
    mockScopeItems.mockResolvedValue([airMovers]);
    mockEstimateCosts.mockResolvedValue({
      items: [
        {
          category: "Equipment",
          description: "Air movers",
          quantity: 2,
          unit: "day",
          rate: 40,
          subtotal: 80,
          costDatabaseId: null,
          isEstimated: true,
        },
      ],
      contingency: 8,
      subtotal: 80,
      total: 88,
      pricingSource: "nrpg-midpoint",
      nrpgCompliant: true,
    });
    const saved = [
      {
        id: "ce1",
        category: "Equipment",
        description: "Air movers",
        quantity: 2,
        unit: "day",
        rate: 40,
        subtotal: 80,
        total: 88,
      },
    ];
    mockSaved.mockResolvedValue(saved);

    const req = new NextRequest(
      "http://localhost:3001/api/inspections/i1/cost-estimates",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ replace: true }),
      },
    );
    const res = await POST(req, { params: Promise.resolve({ id: "i1" }) });
    expect(res.status).toBe(201);
    const json = await res.json();
    expect(json.costEstimates).toHaveLength(1);
    expect(json.summary.total).toBe(88);
    // The scope is read while nobody else can price the job.
    expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(mockScopeItems.mock.invocationCallOrder[0]);
    // The project manager's own line stays.
    expect(tx.costEstimate.deleteMany).toHaveBeenCalledExactlyOnceWith({
      where: { inspectionId: "i1", OR: [{ lineKind: null }, { lineKind: { not: "SPM" } }] },
    });
  });

  describe("RA-7893 business pricing", () => {
    const createdAt = new Date("2026-09-01T00:00:00Z");
    const scoped = {
      id: "i1",
      status: "SCOPED",
      propertyPostcode: "4000",
      createdAt,
    };
    const post = () =>
      POST(
        new NextRequest(
          "http://localhost:3001/api/inspections/i1/cost-estimates",
          { method: "POST", body: JSON.stringify({}) },
        ),
        { params: Promise.resolve({ id: "i1" }) },
      );

    it("prices at the business's rates, resolved from the creator and creation time", async () => {
      const businessRates = { callOutFee: 150 };
      mockFindFirst.mockResolvedValue(scoped);
      mockScopeItems.mockResolvedValue([airMovers]);
      mockResolveInspectionRates.mockResolvedValue({
        ok: true,
        rates: businessRates,
      });
      mockEstimateCosts.mockResolvedValue({ items: [{ warning: "x" }] });

      await post();

      expect(mockResolveInspectionRates).toHaveBeenCalledWith("u1", createdAt);
      const [, , rates, userId] = mockEstimateCosts.mock.calls[0];
      expect(rates).toBe(businessRates);
      expect(userId).toBeNull();
    });

    it("refuses with 403 and prices nothing when the business cannot be proven", async () => {
      mockFindFirst.mockResolvedValue(scoped);
      mockResolveInspectionRates.mockResolvedValue({ ok: false });

      const res = await post();

      expect(res.status).toBe(403);
      expect(mockEstimateCosts).not.toHaveBeenCalled();
      expect(mockTransaction).not.toHaveBeenCalled();
    });
  });
});
