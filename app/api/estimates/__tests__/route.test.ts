/**
 * RA-6961 — POST /api/estimates cross-tenant scopeId regression.
 *
 * Before the fix, the existing-estimate lookup was
 * `findFirst({ where: { OR: [{ reportId }, { scopeId }] } })` with no
 * userId scoping. A caller who owns reportId R1 but supplies a *foreign*
 * scopeId (belonging to another tenant's estimate) would have that OR
 * clause resolve to the foreign estimate, which the route then updates —
 * overwriting another tenant's data and re-parenting it to the caller's
 * own report.
 *
 * The fix adds `userId` at the top level of the `where`, so the OR only
 * ever matches rows already owned by the caller. A foreign scopeId can no
 * longer resolve to someone else's estimate: the lookup returns null and
 * the route falls through to creating a brand-new estimate scoped to the
 * caller instead of mutating the foreign one.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

// RA-8494: the caller here may see money; the money rule is proven in
// technician-no-money.test.ts (see lib/auth/__mocks__/redact-money.ts).
vi.mock("@/lib/auth/redact-money");
import { NextRequest } from "next/server";

const getServerSession = vi.fn();
const applyRateLimit = vi.fn();
const withIdempotency = vi.fn();
const reportFindFirst = vi.fn();
const scopeFindFirst = vi.fn();
const estimateFindFirst = vi.fn();
const estimateCreate = vi.fn();
const estimateUpdate = vi.fn();
const estimateLineItemFindMany = vi.fn();
const prismaTransaction = vi.fn();

vi.mock("next-auth", () => ({
  getServerSession: (...args: unknown[]) => getServerSession(...args),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/rate-limiter", () => ({
  applyRateLimit: (...args: unknown[]) => applyRateLimit(...args),
}));
vi.mock("@/lib/idempotency", () => ({
  withIdempotency: (...args: unknown[]) => withIdempotency(...args),
}));
vi.mock("@/lib/audit-log", () => ({ recordMutationAudit: vi.fn() }));
// RA-8809: what freezes a job's pricing is read by one shared function whose
// queries are proven against a real database (technician-job-pricing-refusals).
const readPricingFreeze = vi.hoisted(() => vi.fn());
vi.mock("@/lib/estimate/pricing-freeze", () => ({ readPricingFreeze }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    // RA-8809: the real access rule runs; with no user row the caller reaches
    // their own records only.
    user: { findUnique: async () => null, findMany: async () => [] },
    $queryRaw: async () => [],
    report: {
      findFirst: (...args: unknown[]) => reportFindFirst(...args),
    },
    scope: {
      findFirst: (...args: unknown[]) => scopeFindFirst(...args),
    },
    estimate: {
      findFirst: (...args: unknown[]) => estimateFindFirst(...args),
      create: (...args: unknown[]) => estimateCreate(...args),
      update: (...args: unknown[]) => estimateUpdate(...args),
    },
    estimateLineItem: {
      findMany: (...args: unknown[]) => estimateLineItemFindMany(...args),
    },
    $transaction: (fn: (tx: unknown) => Promise<unknown>) =>
      prismaTransaction(fn),
  },
}));

import { POST } from "../route";

function makeRequest(body: Record<string, unknown>) {
  return new NextRequest("http://localhost/api/estimates", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  });
}

beforeEach(() => {
  getServerSession.mockReset();
  applyRateLimit.mockReset();
  withIdempotency.mockReset();
  reportFindFirst.mockReset();
  scopeFindFirst.mockReset();
  estimateFindFirst.mockReset();
  estimateCreate.mockReset();
  estimateUpdate.mockReset();
  estimateLineItemFindMany.mockReset();
  prismaTransaction.mockReset();
  readPricingFreeze.mockReset();
  readPricingFreeze.mockResolvedValue({
    scopeApproved: false,
    estimateFrozen: false,
  });
  prismaTransaction.mockImplementation(
    async (fn: (tx: unknown) => Promise<unknown>) =>
      fn((await import("@/lib/prisma")).prisma),
  );

  getServerSession.mockResolvedValue({ user: { id: "user-1" } });
  applyRateLimit.mockResolvedValue(null);
  withIdempotency.mockImplementation(
    async (
      req: Request,
      _userId: string,
      fn: (rawBody: string) => Promise<Response>,
    ) => fn(await req.text()),
  );
  // Own report — passes the tenancy check at the top of the handler.
  reportFindFirst.mockResolvedValue({ id: "report-own" });
  // No scope owned by the caller by default; tests that need a valid
  // scopeId override this.
  scopeFindFirst.mockResolvedValue(null);
});

describe("POST /api/estimates", () => {
  it("RA-6961: a foreign scopeId does not resolve to another tenant's estimate", async () => {
    // Own reportId + own scopeId — passes the RA-6970 ownership check —
    // but no estimate owned by this caller matches reportId or scopeId
    // yet, so the lookup must return null and fall through to create.
    scopeFindFirst.mockResolvedValueOnce({ id: "scope-own" });
    estimateFindFirst.mockResolvedValueOnce(null);
    estimateCreate.mockResolvedValueOnce({
      id: "estimate-new",
      reportId: "report-own",
      scopeId: "scope-own",
      status: "DRAFT",
      version: 1,
      lineItems: [],
    });

    const res = await POST(
      makeRequest({ reportId: "report-own", scopeId: "scope-own" }),
    );

    expect(res.status).toBe(200);
    // The load-bearing assertion: userId must scope the OR lookup, not
    // just be checked afterwards — otherwise a foreign row could still
    // be selected and this test would need to fail below.
    expect(estimateFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          userId: "user-1",
          OR: [{ reportId: "report-own" }, { scopeId: "scope-own" }],
        },
      }),
    );
    // Nothing on any existing (foreign) estimate was touched — the route
    // took the create-new-estimate branch, never calling estimate.update.
    expect(estimateUpdate).not.toHaveBeenCalled();
    expect(estimateCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          reportId: "report-own",
          userId: "user-1",
          createdBy: "user-1",
        }),
      }),
    );
  });

  it("404s before ever touching the estimate table when the report isn't the caller's", async () => {
    // Another account's report: not the caller's, and outside their reach.
    reportFindFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ userId: "user-2" })
      .mockResolvedValueOnce(null);

    const res = await POST(
      makeRequest({ reportId: "report-foreign", scopeId: "scope-foreign" }),
    );

    expect(res.status).toBe(404);
    expect(estimateFindFirst).not.toHaveBeenCalled();
    expect(estimateCreate).not.toHaveBeenCalled();
  });

  it("RA-6970: own reportId + foreign scopeId 404s before touching the estimate table (create branch)", async () => {
    // scope-foreign belongs to another tenant's report — the ownership
    // check must reject it before the create-vs-update lookup ever runs.
    scopeFindFirst.mockResolvedValueOnce(null);

    const res = await POST(
      makeRequest({ reportId: "report-own", scopeId: "scope-foreign" }),
    );

    expect(res.status).toBe(404);
    expect(scopeFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "scope-foreign", reportId: "report-own" },
      }),
    );
    // No cross-tenant reference is created, no @unique-scopeId squat, and
    // no 409-vs-200 existence oracle for scopeId is exposed.
    expect(estimateFindFirst).not.toHaveBeenCalled();
    expect(estimateCreate).not.toHaveBeenCalled();
    expect(estimateUpdate).not.toHaveBeenCalled();
  });

  it("RA-6970: own reportId + foreign scopeId 404s before touching the estimate table (update branch)", async () => {
    // Even when the caller already has an estimate for this report (which
    // would otherwise route through the update branch), a foreign scopeId
    // must still be rejected before existingEstimate is ever looked up.
    scopeFindFirst.mockResolvedValueOnce(null);

    const res = await POST(
      makeRequest({ reportId: "report-own", scopeId: "scope-foreign" }),
    );

    expect(res.status).toBe(404);
    expect(estimateFindFirst).not.toHaveBeenCalled();
    expect(estimateUpdate).not.toHaveBeenCalled();
  });

  it("rejects direct self-approval through the content save endpoint", async () => {
    estimateFindFirst.mockResolvedValueOnce(null);

    const res = await POST(
      makeRequest({ reportId: "report-own", status: "APPROVED" }),
    );

    expect(res.status).toBe(409);
    expect(estimateCreate).not.toHaveBeenCalled();
    expect(estimateUpdate).not.toHaveBeenCalled();
  });

  it.each(["APPROVED", "LOCKED"])(
    "rejects content changes to a %s estimate",
    async (status) => {
      readPricingFreeze.mockResolvedValue({
        scopeApproved: false,
        estimateFrozen: true,
      });
      estimateFindFirst.mockResolvedValueOnce({
        id: "estimate-existing",
        reportId: "report-own",
        scopeId: null,
        userId: "user-1",
        status,
        version: 4,
        lineItems: [],
      });

      const res = await POST(
        makeRequest({
          reportId: "report-own",
          lineItems: [{ description: "Changed after approval" }],
        }),
      );

      expect(res.status).toBe(409);
      expect(estimateLineItemFindMany).not.toHaveBeenCalled();
      expect(estimateUpdate).not.toHaveBeenCalled();
      expect(estimateCreate).not.toHaveBeenCalled();
    },
  );

  it("requires status changes to use the status endpoint", async () => {
    estimateFindFirst.mockResolvedValueOnce({
      id: "estimate-existing",
      reportId: "report-own",
      scopeId: null,
      userId: "user-1",
      status: "DRAFT",
      version: 1,
      lineItems: [],
    });

    const res = await POST(
      makeRequest({ reportId: "report-own", status: "INTERNAL_REVIEW" }),
    );

    expect(res.status).toBe(409);
    expect(estimateUpdate).not.toHaveBeenCalled();
    expect(estimateCreate).not.toHaveBeenCalled();
  });
});
