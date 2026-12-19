/**
 * RA-7664 (interim): the revenue-leakage benchmark is the shared
 * ScopePricingDatabase, built from every business's Ascora invoices. Until it
 * is scoped per business, only a platform operator may run this report.
 *
 * The real gate code runs; only the session and the database are mocked.
 * Every "not called" check is paired with the operator case, where the same
 * mocks are called, so a mock attached to the wrong object cannot pass.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));

const { userFindUnique, integrationFindUnique, jobFindMany, pricingFindMany } =
  vi.hoisted(() => ({
    userFindUnique: vi.fn(),
    integrationFindUnique: vi.fn(),
    jobFindMany: vi.fn(),
    pricingFindMany: vi.fn(),
  }));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: userFindUnique },
    ascoraIntegration: { findUnique: integrationFindUnique },
    ascoraJob: { findMany: jobFindMany },
    scopePricingDatabase: { findMany: pricingFindMany },
  },
}));

import { getServerSession } from "next-auth";
import { GET } from "../route";

const mockSession = getServerSession as unknown as ReturnType<typeof vi.fn>;

const OPERATOR = "u_operator";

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

const req = () =>
  new NextRequest("http://localhost/api/analytics/revenue-leakage");

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("PLATFORM_SUPPORT_USER_IDS", OPERATOR);
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  integrationFindUnique.mockResolvedValue({
    id: "int_1",
    totalJobsImported: 1,
    lastSyncAt: null,
  });
  jobFindMany.mockResolvedValue([
    {
      ascoraJobId: "J-1",
      claimType: "water",
      totalExTax: 100,
      lineItems: [
        {
          partNumber: "P-1",
          description: "Air mover hire",
          quantity: 1,
          unitPriceExTax: 50,
          amountExTax: 50,
        },
      ],
    },
  ]);
  pricingFindMany.mockResolvedValue([
    { partNumber: "P-1", averageUnitPriceAU: 80, medianUnitPriceAU: 75 },
  ]);
});

afterEach(() => {
  vi.unstubAllEnvs();
  warn.mockRestore();
});

function expectNoQuery() {
  expect(integrationFindUnique).not.toHaveBeenCalled();
  expect(jobFindMany).not.toHaveBeenCalled();
  expect(pricingFindMany).not.toHaveBeenCalled();
}

function expectRefusalLogged(status: number) {
  const line = warn.mock.calls.find((c) => c[0] === "[api-refusal]");
  expect(line, "refusal must write an [api-refusal] line").toBeDefined();
  expect(JSON.stringify(line)).toContain(String(status));
}

describe("GET /api/analytics/revenue-leakage is operator-only", () => {
  it("answers an allowlisted operator with an integration and reads the benchmark (positive control)", async () => {
    as(OPERATOR, "ADMIN", "ADMIN");
    const res = await GET(req());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.connected).toBe(true);
    expect(integrationFindUnique).toHaveBeenCalledTimes(1);
    expect(jobFindMany).toHaveBeenCalledTimes(1);
    expect(pricingFindMany).toHaveBeenCalledTimes(1);
  });

  it("refuses a tenant ADMIN who differs from the operator only by allowlist membership", async () => {
    as("u_tenant_admin", "ADMIN", "ADMIN");
    const res = await GET(req());
    expect(res.status).toBe(403);
    expectNoQuery();
    expectRefusalLogged(403);
  });

  it("refuses a business MANAGER", async () => {
    as("u_manager", "MANAGER", "MANAGER");
    const res = await GET(req());
    expect(res.status).toBe(403);
    expectNoQuery();
    expectRefusalLogged(403);
  });

  it("refuses an allowlisted USER (the allowlist never promotes)", async () => {
    vi.stubEnv("PLATFORM_SUPPORT_USER_IDS", "u_listed_user");
    as("u_listed_user", "USER", "USER");
    const res = await GET(req());
    expect(res.status).toBe(403);
    expectNoQuery();
  });

  it("refuses a stale JWT: session says ADMIN, database says USER, id allowlisted", async () => {
    as(OPERATOR, "ADMIN", "USER");
    const res = await GET(req());
    expect(res.status).toBe(403);
    expect(userFindUnique).toHaveBeenCalledTimes(1);
    expectNoQuery();
  });

  it("refuses everyone when the allowlist is empty", async () => {
    vi.stubEnv("PLATFORM_SUPPORT_USER_IDS", "");
    as(OPERATOR, "ADMIN", "ADMIN");
    const res = await GET(req());
    expect(res.status).toBe(403);
    expectNoQuery();
  });

  it("answers 401 without a session", async () => {
    mockSession.mockResolvedValue(null);
    const res = await GET(req());
    expect(res.status).toBe(401);
    expectNoQuery();
    expectRefusalLogged(401);
  });
});
