/**
 * RA-6920 B3 — BOOKKEEPING add-on gate on the integration sync-trigger route.
 *
 * Triggering a sync for Xero/QuickBooks/MYOB requires an ACTIVE
 * FeatureEntitlement for the BOOKKEEPING sku; a non-bookkeeping provider must
 * NOT be gated by this check. requireAddon is mocked so the test runs without
 * a database.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest, NextResponse } from "next/server";

const xero = vi.hoisted(() => ({ create: vi.fn(), sync: vi.fn() }));
vi.mock("@/lib/integrations/xero/client", () => ({ createXeroClient: xero.create }));

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/integrations/subscription-guard", () => ({
  checkIntegrationAccess: vi.fn(async () => ({ isAllowed: true })),
  createSubscriptionRequiredResponse: vi.fn(),
}));
vi.mock("@/lib/integrations", () => ({
  createClientForIntegration: vi.fn(async () => ({
    forConnection: vi.fn(),
    syncClients: vi.fn(async () => 3),
    syncJobs: vi.fn(async () => 5),
  })),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    integration: {
      findFirst: vi.fn(),
      update: vi.fn(),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
  },
}));
vi.mock("@/lib/entitlements", () => ({
  requireAddon: vi.fn(),
}));

import { getServerSession } from "next-auth";
import { prisma } from "@/lib/prisma";
import { requireAddon } from "@/lib/entitlements";
import { POST } from "../route";

const mockSession = getServerSession as unknown as ReturnType<typeof vi.fn>;
const mockRequireAddon = requireAddon as unknown as ReturnType<typeof vi.fn>;
const mockFindFirst = (
  prisma as unknown as { integration: { findFirst: ReturnType<typeof vi.fn> } }
).integration.findFirst;

function makeRequest(): NextRequest {
  return new NextRequest("http://localhost/api/integrations/oauth/xero/sync", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
}

function ctx(provider: string) {
  return { params: Promise.resolve({ provider }) };
}

beforeEach(() => {
  vi.clearAllMocks();
  xero.create.mockResolvedValue({ syncWithLifecycle: xero.sync });
  xero.sync.mockReset().mockResolvedValue({ clientsCount: 3, jobsCount: 5 });
  mockSession.mockResolvedValue({ user: { id: "u_test" } });
  mockFindFirst.mockResolvedValue({
    id: "integration_1",
    userId: "u_test",
    provider: "XERO",
    status: "CONNECTED",
    tenantId: "synthetic-tenant",
    workspaceId: "ws_1",
  });
});

describe("RA-6920 B3 — BOOKKEEPING add-on gate on sync", () => {
  it("returns 402 when the workspace is not entitled to sync Xero", async () => {
    mockRequireAddon.mockResolvedValue({
      allowed: false,
      reason: "NOT_ENTITLED",
      sku: "BOOKKEEPING",
      response: NextResponse.json(
        { error: "add-on required", code: "ADDON_REQUIRED" },
        { status: 402 },
      ),
    });

    const res = await POST(makeRequest(), ctx("xero"));

    expect(res.status).toBe(402);
    expect(mockRequireAddon).toHaveBeenCalledWith("u_test", "BOOKKEEPING");
    // Gated before the integration lookup / sync ever runs.
    expect(mockFindFirst).not.toHaveBeenCalled();
    expect(xero.create).not.toHaveBeenCalled();
    expect(xero.sync).not.toHaveBeenCalled();
  });

  it("returns 402 when not entitled to sync QuickBooks", async () => {
    mockRequireAddon.mockResolvedValue({
      allowed: false,
      reason: "NOT_ENTITLED",
      sku: "BOOKKEEPING",
      response: NextResponse.json(
        { error: "add-on required", code: "ADDON_REQUIRED" },
        { status: 402 },
      ),
    });

    const res = await POST(makeRequest(), ctx("quickbooks"));

    expect(res.status).toBe(402);
  });

  it("returns 402 when not entitled to sync MYOB", async () => {
    mockRequireAddon.mockResolvedValue({
      allowed: false,
      reason: "NOT_ENTITLED",
      sku: "BOOKKEEPING",
      response: NextResponse.json(
        { error: "add-on required", code: "ADDON_REQUIRED" },
        { status: 402 },
      ),
    });

    const res = await POST(makeRequest(), ctx("myob"));

    expect(res.status).toBe(402);
  });

  it("allows an entitled workspace to sync Xero", async () => {
    mockRequireAddon.mockResolvedValue({
      allowed: true,
      sku: "BOOKKEEPING",
      workspaceId: "ws_1",
    });

    const res = await POST(makeRequest(), ctx("xero"));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body).toMatchObject({ clientsSynced: 3, jobsSynced: 5 });
    expect(xero.sync).toHaveBeenCalledWith(
      { syncClients: true, syncJobs: true },
      { expectedTenantId: "synthetic-tenant", expectedUserId: "u_test", expectedWorkspaceId: "ws_1" },
    );
    expect(mockRequireAddon).toHaveBeenCalledWith("u_test", "BOOKKEEPING");
  });

  it("does not gate a non-bookkeeping provider (ServiceM8) on the BOOKKEEPING sku", async () => {
    mockFindFirst.mockResolvedValue({
      id: "integration_2",
      userId: "u_test",
      provider: "SERVICEM8",
      status: "CONNECTED",
    });

    const res = await POST(makeRequest(), ctx("servicem8"));

    expect(res.status).toBe(200);
    expect(mockRequireAddon).not.toHaveBeenCalled();
  });
});

describe("Xero sync upstream error mapping", () => {
  it("returns 504 with an actionable message on TimeoutError", async () => {
    mockRequireAddon.mockResolvedValue({
      allowed: true,
      sku: "BOOKKEEPING",
      workspaceId: "ws_1",
    });

    xero.sync.mockRejectedValueOnce(new DOMException(
      "The operation was aborted due to timeout", "TimeoutError",
    ));

    const res = await POST(makeRequest(), ctx("xero"));

    expect(res.status).toBe(504);
    const body = await res.json();
    expect(body.error?.code).toBe("UPSTREAM_FAILED");
    expect(body.error?.message).toMatch(/timed out/i);
  });

  it("returns 400 when XERO_CLIENT_SECRET is missing during sync", async () => {
    mockRequireAddon.mockResolvedValue({
      allowed: true,
      sku: "BOOKKEEPING",
      workspaceId: "ws_1",
    });

    xero.sync.mockRejectedValueOnce(new Error("XERO_CLIENT_SECRET is not configured"));

    const res = await POST(makeRequest(), ctx("xero"));

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error?.message).toMatch(/XERO_CLIENT_SECRET/);
  });

  it("allows retry in ERROR and delegates the guarded lifecycle with the selected scope", async () => {
    mockRequireAddon.mockResolvedValue({
      allowed: true,
      sku: "BOOKKEEPING",
      workspaceId: "ws_1",
    });
    mockFindFirst.mockResolvedValue({
      id: "integration_1",
      userId: "u_test",
      provider: "XERO",
      status: "ERROR",
      tenantId: "synthetic-tenant",
      workspaceId: "ws_1",
    });

    const mockUpdate = (
      prisma as unknown as {
        integration: { update: ReturnType<typeof vi.fn> };
      }
    ).integration.update;

    const res = await POST(makeRequest(), ctx("xero"));

    expect(res.status).toBe(200);
    expect(mockFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: { in: ["CONNECTED", "ERROR", "SYNCING"] },
        }),
      }),
    );
    expect(xero.sync).toHaveBeenCalledWith(
      { syncClients: true, syncJobs: true },
      { expectedTenantId: "synthetic-tenant", expectedUserId: "u_test", expectedWorkspaceId: "ws_1" },
    );
    // Actual lifecycle transitions and delayed reconnects are exercised by
    // binding-concurrency.test.ts; the route must not overwrite them by id.
    expect(mockUpdate).not.toHaveBeenCalled();
  });
});

// These tests cover route policy/import behaviour; provider identity has dedicated real-service regressions.
vi.mock("@/lib/services/integrations/select-oauth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/services/integrations/select-oauth")>();
  return { ...actual, selectOAuthIntegration: vi.fn(async (input: { prisma: any; userId: string; provider: string; requireReady?: boolean }) => {
    const row = await input.prisma.integration.findFirst({ where: { userId: input.userId, provider: input.provider,
      ...(input.requireReady ? { status: { in: ["CONNECTED", "ERROR", "SYNCING"] } } : {}) } });
    return row ? { ok: true, data: row } : { ok: false, reason: "NOT_FOUND" };
  }) };
});

it("says how many records of a sync could not be saved", async () => {
  mockRequireAddon.mockResolvedValue({ allowed: true });
  xero.create.mockResolvedValue({ syncWithLifecycle: xero.sync, notSaved: 2 });
  const body = await (await POST(makeRequest(), ctx("xero"))).json();
  expect(body).toMatchObject({ success: true, notSaved: 2 });
  expect(body.message).toBe("Synced 3 clients and 5 jobs from Xero. 2 could not be saved");
});
