/**
 * RA-8043 (21/10/2026): the claims board listed every tenant's claims to any
 * ADMIN, and every self-registered firm owner is an ADMIN, so one firm saw
 * another firm's property addresses. The board now uses the tenancy helper's
 * report reach.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

const viewer = vi.hoisted(() => ({ role: "USER", organizationId: "org-1" as string | null }));
const reportReach = vi.hoisted(() => vi.fn());
const progressFindMany = vi.hoisted(() => vi.fn());
const progressCount = vi.hoisted(() => vi.fn());
const progressGroupBy = vi.hoisted(() => vi.fn());

vi.mock("next/navigation", () => ({ redirect: vi.fn() }));
vi.mock("next-auth", () => ({
  getServerSession: async () => ({ user: { id: "u1", role: viewer.role } }),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/auth/assert-tenancy", () => ({
  resolveTotalsReach: (...a: unknown[]) => reportReach(...a),
}));
const madeElsewhere = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth/own-records", () => ({
  ownRecords: async (userId: string) => ({ userId }),
  madeElsewhere,
}));
const transaction = vi.hoisted(() => vi.fn());
vi.mock("@/lib/prisma", () => {
  const prisma = {
    $transaction: (run: (tx: unknown) => unknown, options: unknown) => {
      transaction(options);
      return run(prisma);
    },
    user: { findUnique: async () => viewer },
    claimProgress: {
      findMany: (...a: unknown[]) => progressFindMany(...a),
      count: (...a: unknown[]) => progressCount(...a),
      groupBy: (...a: unknown[]) => progressGroupBy(...a),
    },
  };
  return { prisma };
});

import { ClaimState } from "@prisma/client";
import ClaimsIndexPage from "../page";

// The workspace reach the tenancy helper gives an admin of org-1.
const ORG_REACH = { AND: [{ OR: [{ userId: "u1" }, { user: { organizationId: "org-1" } }] }] };
const ORG_SCOPE = { AND: [ORG_REACH, { NOT: [] }] };

// Active claims in two workspaces: org-1 (the viewer u1 and member u2) and org-9.
const rows = [
  { id: "cp-own", userId: "u1", org: "org-1", address: "1 Alpha Own St" },
  { id: "cp-member", userId: "u2", org: "org-1", address: "2 Alpha Member St" },
  { id: "cp-other", userId: "u9", org: "org-9", address: "9 Bravo Firm St" },
];

/** Applies the where the page sends, as the database would. */
const fakeDb = async (args: unknown) => {
  const report = (args as { where?: { report?: Record<string, unknown> } } | undefined)?.where?.report;
  const visible = rows.filter((r) =>
    report === undefined
      ? true
      : report.userId !== undefined
        ? r.userId === report.userId
        : JSON.stringify(report) === JSON.stringify(ORG_SCOPE) &&
          (r.userId === "u1" || r.org === "org-1"),
  );
  return visible.map((r) => ({
    id: r.id,
    reportId: `rep-${r.id}`,
    currentState: "DRYING_ACTIVE",
    version: 1,
    closedAt: null,
    managerReviewRequired: false,
    createdAt: new Date("2026-10-18T01:00:00Z"),
    updatedAt: new Date("2026-10-20T01:00:00Z"),
    report: { id: `rep-${r.id}`, propertyAddress: r.address, hazardType: "Water", title: null },
  }));
};

const whereSent = () => (progressFindMany.mock.calls[0]?.[0] as { where?: unknown } | undefined)?.where;

async function boardAs(role: string) {
  viewer.role = role;
  return renderToStaticMarkup(await ClaimsIndexPage());
}

beforeEach(() => {
  viewer.role = "USER";
  viewer.organizationId = "org-1";
  madeElsewhere.mockReset().mockResolvedValue([]);
  reportReach.mockReset().mockResolvedValue({ ok: true, data: ORG_REACH });
  progressFindMany.mockReset().mockImplementation(fakeDb);
  progressCount.mockReset().mockImplementation(async (args: unknown) => (await fakeDb(args)).length);
  progressGroupBy.mockReset().mockImplementation(async (args: unknown) => [
    { currentState: "DRYING_ACTIVE", _count: { _all: (await fakeDb(args)).length } },
  ]);
});

describe("claims board scope (RA-8043)", () => {
  it("scopes a firm admin to their own workspace's claims, never another firm's [r8-c55]", async () => {
    const html = await boardAs("ADMIN");
    expect(whereSent()).toEqual({ report: ORG_SCOPE });
    expect(html).toContain("2 Alpha Member St");
    expect(html).not.toContain("9 Bravo Firm St");
  });

  it("asks for a reach that stays in one business, even for platform support [r8-c55]", async () => {
    // resolveTotalsReach is that reach (lib/auth/__tests__/totals-reach.test.ts).
    await boardAs("ADMIN");
    expect(reportReach).toHaveBeenCalledWith(expect.anything(), "read");
  });

  it("shows an admin in no business their own claims, and calls them that", async () => {
    viewer.organizationId = null;
    const html = await boardAs("ADMIN");
    expect(whereSent()).toEqual({ report: { userId: "u1" } });
    expect(html).toContain("Claims from your own reports.");
    expect(html).not.toContain("workspace —");
  });

  it("scopes a non-admin to their own claims [r8-c55]", async () => {
    const html = await boardAs("USER");
    expect(whereSent()).toEqual({ report: { userId: "u1" } });
    expect(reportReach).not.toHaveBeenCalled();
    expect(html).toContain("1 Alpha Own St");
    expect(html).not.toContain("2 Alpha Member St");
    expect(html).not.toContain("9 Bravo Firm St");
  });

  it("falls back to the admin's own claims when the reach is refused [r8-c55]", async () => {
    reportReach.mockResolvedValue({ ok: false, status: 403, reason: "Forbidden" });
    const html = await boardAs("ADMIN");
    expect(whereSent()).toEqual({ report: { userId: "u1" } });
    expect(html).not.toContain("9 Bravo Firm St");
  });

  it("falls back to the admin's own claims when the reach throws [r8-c55]", async () => {
    reportReach.mockRejectedValue(new Error("db down"));
    const html = await boardAs("ADMIN");
    expect(whereSent()).toEqual({ report: { userId: "u1" } });
    expect(html).not.toContain("9 Bravo Firm St");
  });
});

describe("claims board figures", () => {
  it("shows a claim in every state in one column, read at one moment", async () => {
    progressGroupBy.mockResolvedValue(
      Object.values(ClaimState).map((currentState) => ({ currentState, _count: { _all: 1 } })),
    );
    const html = (await boardAs("USER")).replaceAll("<!-- -->", "");
    const counts = [...html.matchAll(/<span class="text-\[10px\] text-muted-foreground">(\d+)<\/span>/g)];
    expect(counts).toHaveLength(5);
    expect(counts.reduce((sum, [, n]) => sum + Number(n), 0)).toBe(Object.values(ClaimState).length);
    expect(html).toContain("On hold, disputed or withdrawn");
    expect(transaction).toHaveBeenLastCalledWith(expect.objectContaining({ isolationLevel: "RepeatableRead" }));
  });

  it.each(Object.values(ClaimState))("shows a claim in %s as a card in the column that counts it", async (state) => {
    progressGroupBy.mockResolvedValue([{ currentState: state, _count: { _all: 1 } }]);
    progressCount.mockResolvedValue(1);
    progressFindMany.mockImplementation(async ({ where }: { where: { currentState?: { in: string[] } } }) =>
      !where.currentState || where.currentState.in.includes(state)
        ? [{
            id: "cp", reportId: "rep", currentState: state, version: 1, closedAt: null, managerReviewRequired: false,
            createdAt: new Date(), updatedAt: new Date(),
            report: { id: "rep", propertyAddress: "The one claim", hazardType: "Water", title: null },
          }]
        : [],
    );
    const html = (await boardAs("USER")).replaceAll("<!-- -->", "");
    const columns = html.slice(0, html.indexOf("<table")).split("min-h-[8rem]").slice(1);
    const holding = columns.filter((column) => column.includes("The one claim"));
    expect(holding).toHaveLength(1);
    expect(holding[0]).toMatch(/text-\[10px\] text-muted-foreground">1</);
    const name =
      state === "INTAKE" ? "Intake"
      : /^STABILISATION/.test(state) ? "Stabilisation"
      : /^(DRYING|SCOPE|VARIATION)/.test(state) ? "Drying"
      : /^(CLOSEOUT|INVOICE|CLOSED)/.test(state) ? "Closeout"
      : "On hold, disputed or withdrawn";
    expect(holding[0]).toContain(`>${name}</p>`);
  });

  it("says so when it could load only the admin's own claims", async () => {
    expect(await boardAs("ADMIN")).toContain("All claims across the workspace");
    reportReach.mockRejectedValue(new Error("db down"));
    const html = await boardAs("ADMIN");
    expect(html).toContain("Only your own claims");
    expect(html).not.toContain("All claims across the workspace");
  });
});

describe("claims board past one page", () => {
  // 101 claims: the oldest, on page 2, is the only one still open and in need of review.
  const many = Array.from({ length: 101 }, (_, i) => ({
    id: `cp-${i}`,
    reportId: `rep-${i}`,
    currentState: i === 100 ? "INTAKE" : "CLOSED",
    version: 1,
    closedAt: i === 100 ? null : new Date("2026-10-19T01:00:00Z"),
    managerReviewRequired: i === 100,
    createdAt: new Date("2026-10-18T01:00:00Z"),
    updatedAt: new Date("2026-10-20T01:00:00Z"),
    report: { id: `rep-${i}`, propertyAddress: `Claim number ${i}.`, hazardType: "Water", title: null },
  }));
  type Args = {
    where: { closedAt?: null; managerReviewRequired?: boolean; currentState?: { in: string[] } };
    skip?: number;
    take?: number;
  };
  const matching = ({ where }: Args) =>
    many.filter(
      (c) =>
        (where.closedAt === undefined || c.closedAt === null) &&
        (where.managerReviewRequired === undefined || c.managerReviewRequired) &&
        (!where.currentState || where.currentState.in.includes(c.currentState)),
    );

  beforeEach(() => {
    progressFindMany.mockImplementation(async (args: Args) =>
      matching(args).slice(args.skip ?? 0, (args.skip ?? 0) + (args.take ?? Infinity)),
    );
    progressCount.mockImplementation(async (args: Args) => matching(args).length);
    progressGroupBy.mockResolvedValue([
      { currentState: "CLOSED", _count: { _all: 100 } },
      { currentState: "INTAKE", _count: { _all: 1 } },
    ]);
  });

  const table = (html: string) => html.slice(html.indexOf("<table"));

  it("counts every claim, not only the page shown", async () => {
    const html = (await boardAs("USER")).replaceAll("<!-- -->", "");
    expect(html).toContain("101 total");
    expect(html).toContain("1 open");
    expect(html).toContain("1 need review");
    // The board still shows the open job, though it isn't in the first 100 rows.
    expect(html).toContain("Claim number 100.");
    expect(table(html)).not.toContain("Claim number 100.");
    expect(html).toContain("/dashboard/claims?page=2");
  });

  it("reaches the older claims on the next page", async () => {
    const html = renderToStaticMarkup(
      await ClaimsIndexPage({ searchParams: Promise.resolve({ page: "2" }) }),
    );
    expect(table(html)).toContain("Claim number 100.");
    expect(table(html)).not.toContain("Claim number 0.");
  });

  it.each(["0", "-3", "99", "abc"])("shows a real page when asked for page %s", async (page) => {
    await ClaimsIndexPage({ searchParams: Promise.resolve({ page }) });
    expect([0, 100]).toContain((progressFindMany.mock.calls[0][0] as Args).skip);
  });
});
