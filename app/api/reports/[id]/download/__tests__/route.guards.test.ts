import { afterEach, describe, it, expect, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";

// STORM T4 — report PDF download guards (Marcus). Pairs with the client fix
// that now surfaces a failed download. Locks the server contract: auth,
// active-subscription entitlement, and tenant-scoped ownership — the failures
// the UI must report instead of silently swallowing.

const getServerSession = vi.fn();
vi.mock("next-auth", () => ({
  getServerSession: (...a: unknown[]) => getServerSession(...a),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
// RA-7769: report reads resolve reach from the database; the org-reach
// behaviour itself is proved in __tests__/read-routes.org-reach.integration.test.ts.
vi.mock("@/lib/auth/assert-tenancy", () => ({
  resolveReportFinancialReach: async () => ({
    ok: true,
    data: { AND: [{ OR: [{ userId: "reach-user" }] }] },
  }),
}));

const userFindUnique = vi.fn();
const reportFindFirst = vi.fn();
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: (...a: unknown[]) => userFindUnique(...a) },
    report: { findFirst: (...a: unknown[]) => reportFindFirst(...a) },
    scope: { findFirst: vi.fn() },
    estimate: { findFirst: vi.fn() },
  },
}));
vi.mock("@/lib/api-errors", () => ({
  apiError: (_req: unknown, opts: { message: string; status: number }) =>
    new Response(JSON.stringify({ error: opts.message }), {
      status: opts.status,
      headers: { "content-type": "application/json" },
    }),
  fromException: () =>
    new Response(JSON.stringify({ error: "server" }), { status: 500 }),
}));

import { GET } from "../route";

const req = () => new NextRequest("http://localhost/api/reports/r_1/download");
const ctx = { params: Promise.resolve({ id: "r_1" }) };

afterEach(() => vi.unstubAllEnvs());

beforeEach(() => {
  getServerSession.mockReset();
  userFindUnique.mockReset();
  reportFindFirst.mockReset();
});

describe("GET /api/reports/[id]/download", () => {
  it("returns 401 when unauthenticated", async () => {
    getServerSession.mockResolvedValueOnce(null);
    const res = await GET(req(), ctx);
    expect(res.status).toBe(401);
  });

  // RA-8494: the price gate runs first and fails closed on a missing user row.
  it("refuses with 403 when the session user no longer exists", async () => {
    getServerSession.mockResolvedValueOnce({ user: { id: "u_1" } });
    userFindUnique.mockResolvedValueOnce(null);
    const res = await GET(req(), ctx);
    expect(res.status).toBe(403);
    expect(reportFindFirst).not.toHaveBeenCalled();
  });

  it("returns 402 when the subscription is not active", async () => {
    getServerSession.mockResolvedValueOnce({ user: { id: "u_1" } });
    userFindUnique.mockResolvedValue({ id: "u_1", subscriptionStatus: "EXPIRED" });
    const res = await GET(req(), ctx);
    expect(res.status).toBe(402);
  });

  // Founder ruling 17/12/2026: a self-hosted copy has a licence, not a plan on
  // the shared deployment, and exporting works even when the licence is unpaid.
  it("a self-hosted copy exports without a shared-hosting plan", async () => {
    vi.stubEnv("SELF_HOSTED", "true");
    getServerSession.mockResolvedValueOnce({ user: { id: "u_1" } });
    userFindUnique.mockResolvedValue({ id: "u_1", role: "ADMIN", subscriptionStatus: "EXPIRED" });
    reportFindFirst.mockResolvedValueOnce({ id: "r_1" });
    const res = await GET(req(), ctx);
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toBe("/api/reports/r_1/pdf");
  });

  // RA-8973: behind the production proxy request.url carries the internal
  // host, so a redirect built from it sent the browser to localhost.
  it("redirects to the PDF on the host the browser asked, not the one in request.url", async () => {
    getServerSession.mockResolvedValueOnce({ user: { id: "u_1" } });
    userFindUnique.mockResolvedValue({
      id: "u_1",
      role: "ADMIN",
      subscriptionStatus: "ACTIVE",
    });
    reportFindFirst.mockResolvedValueOnce({ id: "r_1" });

    const res = await GET(
      new NextRequest("https://localhost:8080/api/reports/r_1/download"),
      ctx,
    );

    expect(res.status).toBe(307);
    // Relative, so the browser resolves it against the address it requested.
    expect(res.headers.get("location")).toBe("/api/reports/r_1/pdf");
  });

  it("returns 404 (tenant-scoped) when the report is not the caller's", async () => {
    getServerSession.mockResolvedValueOnce({ user: { id: "u_1" } });
    userFindUnique.mockResolvedValue({ id: "u_1", subscriptionStatus: "ACTIVE" });
    reportFindFirst.mockResolvedValueOnce(null);
    const res = await GET(req(), ctx);
    expect(res.status).toBe(404);
    // Ownership is enforced in the query, not post-hoc.
    expect(reportFindFirst.mock.calls[0][0].where).toEqual({
      AND: [{ id: "r_1" }, { AND: [{ OR: [{ userId: "reach-user" }] }] }],
    });
  });
});
