/**
 * RA-7664 (interim): ScopePricingDatabase has no business column, so every
 * row is built from every business's Ascora invoices. Until it is scoped per
 * business, only a RestoreAssist platform operator (DB-verified ADMIN on the
 * PLATFORM_SUPPORT_USER_IDS allowlist) may read it or change its counts.
 *
 * The real gate code (lib/admin-auth.ts, lib/auth/assert-tenancy.ts) runs
 * here; only the session and the database are mocked. The allowlist is set
 * per test and cleared after, because it is read at call time.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));

const {
  userFindUnique,
  pricingFindMany,
  pricingCount,
  pricingFindUnique,
  pricingUpdate,
} = vi.hoisted(() => ({
  userFindUnique: vi.fn(),
  pricingFindMany: vi.fn(),
  pricingCount: vi.fn(),
  pricingFindUnique: vi.fn(),
  pricingUpdate: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: userFindUnique },
    scopePricingDatabase: {
      findMany: pricingFindMany,
      count: pricingCount,
      findUnique: pricingFindUnique,
      update: pricingUpdate,
    },
  },
}));

import { getServerSession } from "next-auth";
import { GET, POST } from "../route";

const mockSession = getServerSession as unknown as ReturnType<typeof vi.fn>;

const OPERATOR = "u_operator";
const TENANT_ADMIN = "u_tenant_admin";

/** Session role and database role are set independently (stale-JWT case). */
function as(id: string, sessionRole: string, dbRole: string) {
  mockSession.mockResolvedValue({ user: { id, role: sessionRole } });
  userFindUnique.mockResolvedValue({
    id,
    role: dbRole,
    organizationId: "org_1",
    organizationLeftAt: null,
    organizationLeftId: null,
    organization: { ownerId: id },
  });
}

const getReq = () =>
  new NextRequest("http://localhost/api/ascora/pricing-database?limit=10");
const postReq = () =>
  new NextRequest("http://localhost/api/ascora/pricing-database", {
    method: "POST",
    body: JSON.stringify({ partNumber: "P-1", accepted: true }),
    headers: { "content-type": "application/json" },
  });

const HANDLERS = [
  { name: "GET", call: () => GET(getReq()), priceCall: () => pricingFindMany },
  { name: "POST", call: () => POST(postReq()), priceCall: () => pricingFindUnique },
] as const;

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("PLATFORM_SUPPORT_USER_IDS", OPERATOR);
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  pricingFindMany.mockResolvedValue([
    { partNumber: "P-1", averageUnitPriceAU: 4242, medianUnitPriceAU: 4040 },
  ]);
  pricingCount.mockResolvedValue(1);
  pricingFindUnique.mockResolvedValue({
    partNumber: "P-1",
    acceptedCount: 1,
    rejectedCount: 0,
  });
  pricingUpdate.mockResolvedValue({ partNumber: "P-1" });
});

afterEach(() => {
  vi.unstubAllEnvs();
  warn.mockRestore();
});

function expectNoPriceQuery() {
  expect(pricingFindMany).not.toHaveBeenCalled();
  expect(pricingCount).not.toHaveBeenCalled();
  expect(pricingFindUnique).not.toHaveBeenCalled();
  expect(pricingUpdate).not.toHaveBeenCalled();
}

function expectRefusalLogged(status: number) {
  const line = warn.mock.calls.find((c) => c[0] === "[api-refusal]");
  expect(line, "refusal must write an [api-refusal] line").toBeDefined();
  expect(JSON.stringify(line)).toContain(String(status));
}

describe.each(HANDLERS)("/api/ascora/pricing-database $name is operator-only", (h) => {
  it("answers an allowlisted, DB-verified ADMIN (positive control)", async () => {
    as(OPERATOR, "ADMIN", "ADMIN");
    const res = await h.call();
    expect(res.status).toBe(200);
    expect(h.priceCall()).toHaveBeenCalledTimes(1);
  });

  it("refuses a tenant ADMIN who differs from the operator only by allowlist membership", async () => {
    as(TENANT_ADMIN, "ADMIN", "ADMIN");
    const res = await h.call();
    expect(res.status).toBe(403);
    expectNoPriceQuery();
    expectRefusalLogged(403);
  });

  it("refuses a business MANAGER", async () => {
    as("u_manager", "MANAGER", "MANAGER");
    const res = await h.call();
    expect(res.status).toBe(403);
    expectNoPriceQuery();
    expectRefusalLogged(403);
  });

  it("refuses an allowlisted USER (the allowlist never promotes)", async () => {
    vi.stubEnv("PLATFORM_SUPPORT_USER_IDS", "u_listed_user");
    as("u_listed_user", "USER", "USER");
    const res = await h.call();
    expect(res.status).toBe(403);
    expectNoPriceQuery();
  });

  it("refuses a stale JWT: session says ADMIN, database says USER, id allowlisted", async () => {
    as(OPERATOR, "ADMIN", "USER");
    const res = await h.call();
    expect(res.status).toBe(403);
    expect(userFindUnique).toHaveBeenCalledTimes(1);
    expectNoPriceQuery();
  });

  it("refuses everyone when the allowlist is empty", async () => {
    vi.stubEnv("PLATFORM_SUPPORT_USER_IDS", "");
    as(OPERATOR, "ADMIN", "ADMIN");
    const res = await h.call();
    expect(res.status).toBe(403);
    expectNoPriceQuery();
  });

  it("answers 401 without a session", async () => {
    mockSession.mockResolvedValue(null);
    const res = await h.call();
    expect(res.status).toBe(401);
    expectNoPriceQuery();
    expectRefusalLogged(401);
  });
});

describe("/api/ascora/pricing-database POST still records the acceptance for an operator", () => {
  // The positive control above proves the gate opens; this proves the write
  // behind it still happens, so a POST that stopped saving cannot pass.
  it("updates P-1 once with the new counts", async () => {
    as(OPERATOR, "ADMIN", "ADMIN");
    const res = await POST(postReq());
    expect(res.status).toBe(200);
    expect(pricingUpdate).toHaveBeenCalledTimes(1);
    expect(pricingUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { partNumber: "P-1" },
        data: {
          acceptedCount: 2,
          rejectedCount: 0,
          usageCount: { increment: 1 },
          acceptanceRate: 1,
        },
      }),
    );
  });
});
