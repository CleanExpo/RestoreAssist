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
import { expectRefused } from "@/tests/helpers/expect-refused";

const getServerSession = vi.fn();
const applyRateLimit = vi.fn();
const withIdempotency = vi.fn();
const reportFindFirst = vi.fn();
const scopeFindFirst = vi.fn();
const estimateFindFirst = vi.fn();
const estimateCreate = vi.fn();
const estimateUpdate = vi.fn();
const estimateLineItemFindMany = vi.fn();
const estimateLineItemUpdate = vi.fn();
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
// RA-7650: the GST rate comes from the report owner's organisation.
const resolveUserGstTreatment = vi.hoisted(() => vi.fn());
vi.mock("@/lib/gst/resolve-user-gst", () => ({ resolveUserGstTreatment }));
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
    reportApproval: { findUnique: async () => null },
    estimateLineItem: {
      findMany: (...args: unknown[]) => estimateLineItemFindMany(...args),
      update: (...args: unknown[]) => estimateLineItemUpdate(...args),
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
  estimateLineItemUpdate.mockReset();
  prismaTransaction.mockReset();
  resolveUserGstTreatment.mockReset();
  resolveUserGstTreatment.mockResolvedValue({ ratePercent: 10 });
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

// RA-7650 — the server works out the totals from the lines. The figures in the
// request are what the browser happened to show and are ignored.
describe("POST /api/estimates totals", () => {
  const lineItems = [
    {
      category: "Labour",
      description: "Call out",
      qty: 1,
      unit: "item",
      rate: 100,
    },
    {
      category: "Materials",
      description: "Plasterboard",
      qty: 1,
      unit: "item",
      rate: 50,
    },
    {
      category: "Uncategorised",
      description: "Sundry",
      qty: 1,
      unit: "item",
      rate: 25,
    },
    {
      code: "EQ-1",
      category: "Mitigation/Drying",
      description: "Air Mover - 2 units x 3 days",
      qty: 6,
      unit: "days",
      rate: 0,
      subtotal: 0,
      equipmentData: { type: "Air Mover", quantity: 2, duration: 3 },
    },
  ];
  const body = {
    reportId: "report-own",
    lineItems,
    rateTables: { equipment: { airMover: { day: 40, week: 160, month: 500 } } },
    commercialParams: { gstPercent: 10 },
    labourSubtotal: 1,
    subtotalExGST: 1,
    gst: 0.1,
    totalIncGST: 1.1,
  };
  const saved = (data: Record<string, unknown>) => ({
    id: "estimate-new",
    version: 1,
    ...data,
    lineItems: [],
  });

  beforeEach(() => {
    estimateCreate.mockImplementation(async ({ data }) => saved(data));
    estimateUpdate.mockImplementation(async ({ data }) => saved(data));
  });

  it("saves a total that includes all four lines", async () => {
    estimateFindFirst.mockResolvedValueOnce(null);

    const res = await POST(makeRequest(body));

    expect(res.status).toBe(200);
    const { data } = estimateCreate.mock.calls[0][0];
    expect(data).toMatchObject({
      labourSubtotal: 100,
      equipmentSubtotal: 240,
      chemicalsSubtotal: 75,
      subtotalExGST: 415,
      gst: 41.5,
      totalIncGST: 456.5,
    });
    expect(
      data.lineItems.create.map((li: { subtotal: number }) => li.subtotal),
    ).toEqual([100, 50, 25, 240]);
  });

  it("takes the GST rate from the report owner's organisation, not the request", async () => {
    resolveUserGstTreatment.mockResolvedValue({ ratePercent: 15 });
    estimateFindFirst.mockResolvedValueOnce(null);

    await POST(makeRequest(body));

    expect(resolveUserGstTreatment).toHaveBeenCalledWith("user-1");
    const { data } = estimateCreate.mock.calls[0][0];
    expect(data.gst).toBe(62.25);
    expect(data.totalIncGST).toBe(477.25);
    expect(JSON.parse(data.commercialParams).gstPercent).toBe(15);
  });

  const reloaded = (subtotal: number) => ({
    ...lineItems[3],
    id: "li-eq",
    equipmentData: undefined,
    subtotal,
  });
  const stored = () => {
    estimateFindFirst.mockResolvedValueOnce({
      id: "estimate-1",
      status: "DRAFT",
      version: 1,
      rateTables: null,
      commercialParams: null,
    });
    estimateLineItemFindMany.mockResolvedValueOnce([
      { id: "li-eq", subtotal: 240 },
    ]);
    estimateLineItemUpdate.mockResolvedValue({});
  };

  it("keeps the stored amount, not the request's, on a saved line with no rate", async () => {
    stored();

    await POST(
      makeRequest({ reportId: "report-own", lineItems: [reloaded(99999)] }),
    );

    expect(estimateUpdate.mock.calls[0][0].data.equipmentSubtotal).toBe(240);
    expect(estimateLineItemUpdate.mock.calls[0][0].data.subtotal).toBe(240);
  });

  it("zeroes a saved line the screen shows as zero", async () => {
    stored();

    await POST(
      makeRequest({ reportId: "report-own", lineItems: [reloaded(0)] }),
    );

    expect(estimateUpdate.mock.calls[0][0].data.totalIncGST).toBe(0);
    expect(estimateLineItemUpdate.mock.calls[0][0].data.subtotal).toBe(0);
  });

  const amounts: [string, unknown][] = [
    ["no amount", undefined],
    ["null", null],
    ["text zero", "0"],
    ["empty text", ""],
    ["words", "abc"],
    ["false", false],
    ["an object", {}],
    ["another number", 999],
  ];

  it.each(amounts)(
    "keeps a stored amount when the request sends %s",
    async (_name, subtotal) => {
      stored();
      const line = { ...reloaded(0), subtotal };

      await POST(makeRequest({ reportId: "report-own", lineItems: [line] }));

      expect(estimateLineItemUpdate.mock.calls[0][0].data.subtotal).toBe(240);
      expect(estimateUpdate.mock.calls[0][0].data.equipmentSubtotal).toBe(240);
    },
  );

  it.each(amounts)(
    "gives a new line with no rate nothing when it sends %s",
    async (_name, subtotal) => {
      estimateFindFirst.mockResolvedValueOnce(null);
      const line = { ...okLine, rate: 0, subtotal };

      await POST(makeRequest({ reportId: "report-own", lineItems: [line] }));

      const { data } = estimateCreate.mock.calls[0][0];
      expect(data.lineItems.create[0].subtotal).toBe(0);
      expect(data.totalIncGST).toBe(0);
    },
  );

  it("gives a new line with no rate nothing, whatever amount it claims", async () => {
    estimateFindFirst.mockResolvedValueOnce(null);

    await POST(
      makeRequest({
        reportId: "report-own",
        lineItems: [
          {
            category: "Materials",
            description: "Claimed",
            qty: 1,
            unit: "item",
            rate: 0,
            subtotal: 50000,
          },
        ],
      }),
    );

    const { data } = estimateCreate.mock.calls[0][0];
    expect(data.totalIncGST).toBe(0);
    expect(data.lineItems.create[0].subtotal).toBe(0);
  });

  it("refuses the same stored line sent twice, which would be counted twice", async () => {
    stored();

    const res = await POST(
      makeRequest({
        reportId: "report-own",
        lineItems: [reloaded(240), reloaded(240)],
      }),
    );

    await expectRefused(res, 400, /same line/i);
    expect(estimateUpdate).not.toHaveBeenCalled();
    expect(estimateLineItemUpdate).not.toHaveBeenCalled();
  });

  const okLine = {
    category: "Materials",
    description: "Timber",
    qty: 1,
    unit: "item",
  };

  it.each([
    ["a line that is not an object", null],
    ["a numeric code", { ...okLine, code: 2, rate: 10 }],
    ["a numeric description", { ...okLine, description: 7, rate: 10 }],
    ["a numeric category", { ...okLine, category: 3, rate: 10 }],
    ["no category", { ...okLine, rate: 10, category: null }],
    ["no description", { ...okLine, rate: 10, description: undefined }],
    ["no unit", { ...okLine, rate: 10, unit: undefined }],
    ["a numeric unit", { ...okLine, rate: 10, unit: 4 }],
    ["a numeric formula", { ...okLine, rate: 10, formula: 4 }],
    ["a numeric change reason", { ...okLine, rate: 10, changeReason: 4 }],
    ["a numeric catalogue id", { ...okLine, rate: 10, sourceCostItemId: 4 }],
    ["a scope flag as text", { ...okLine, rate: 10, isScopeLinked: "yes" }],
    ["a fractional order", { ...okLine, rate: 10, displayOrder: 1.5 }],
    ["an order out of range", { ...okLine, rate: 10, displayOrder: 3e9 }],
    [
      "a numeric equipment type",
      { ...okLine, equipmentData: { type: 2, quantity: 1, duration: 1 } },
    ],
  ])("refuses %s and writes nothing", async (_name, item) => {
    estimateFindFirst.mockResolvedValueOnce(null);

    const res = await POST(makeRequest({ ...body, lineItems: [item] }));

    await expectRefused(res, 400, /line item/i);
    expect(estimateCreate).not.toHaveBeenCalled();
  });

  it("refuses amounts too large to hold as money", async () => {
    estimateFindFirst.mockResolvedValueOnce(null);

    const res = await POST(
      makeRequest({
        ...body,
        lineItems: [{ ...okLine, qty: 2, rate: 1e308 }],
      }),
    );

    await expectRefused(res, 400, /too large/i);
    expect(estimateCreate).not.toHaveBeenCalled();
  });

  // One rule for every number a save writes, so a value cannot hide inside a
  // total that happens to come out small.
  const timber = { ...okLine, rate: 10 };
  it.each([
    [
      "two huge lines that cancel each other",
      [
        { ...timber, rate: 1e308 },
        { ...timber, rate: -1e308 },
      ],
    ],
    ["a huge rate on no quantity", [{ ...timber, qty: 0, rate: 1e308 }]],
    ["a huge quantity at no rate", [{ ...timber, qty: 1e308, rate: 0 }]],
    ["a quantity sent as text", [{ ...timber, qty: "2" }]],
    ["a line with no rate field", [okLine]],
  ])("refuses %s and writes nothing", async (_name, items) => {
    estimateFindFirst.mockResolvedValueOnce(null);

    const res = await POST(makeRequest({ ...body, lineItems: items }));

    await expectRefused(res, 400, /missing or too large/i);
    expect(estimateCreate).not.toHaveBeenCalled();
  });

  it.each([
    ["a numeric scope id", { scopeId: 5 }],
    ["a duration in words", { estimatedDuration: "a week" }],
    ["a version in words", { version: "two" }],
  ])("refuses %s and writes nothing", async (_name, extra) => {
    estimateFindFirst.mockResolvedValueOnce(null);

    const res = await POST(makeRequest({ ...body, ...extra }));

    await expectRefused(res, 400, /estimate field/i);
    expect(estimateCreate).not.toHaveBeenCalled();
  });

  it("saves nothing when the business has no country to take GST from", async () => {
    resolveUserGstTreatment.mockRejectedValue(
      Object.assign(new Error("Organization locale is required"), {
        code: "ORGANIZATION_LOCALE_REQUIRED",
      }),
    );

    const res = await POST(makeRequest(body));

    await expectRefused(res, 422, /organisation locale/i);
    expect(estimateCreate).not.toHaveBeenCalled();
    expect(estimateUpdate).not.toHaveBeenCalled();
  });

  it("keeps an equipment line's amount when a reloaded estimate is saved again", async () => {
    estimateFindFirst.mockResolvedValueOnce({
      id: "estimate-1",
      status: "DRAFT",
      version: 1,
      rateTables: null,
      commercialParams: JSON.stringify({ overheadsPercent: 10 }),
    });
    estimateLineItemFindMany.mockResolvedValueOnce([
      { id: "li-eq", subtotal: 240 },
    ]);

    // As the database returns it: no equipmentData, and a body with no
    // commercial parameters keeps the stored ones.
    await POST(
      makeRequest({
        reportId: "report-own",
        lineItems: [reloaded(240)],
      }),
    );

    const { data } = estimateUpdate.mock.calls[0][0];
    expect(data.equipmentSubtotal).toBe(240);
    expect(data.overheads).toBe(24);
    expect(data.totalIncGST).toBe(290.4);
    expect(JSON.parse(data.commercialParams).overheadsPercent).toBe(10);
  });
});
