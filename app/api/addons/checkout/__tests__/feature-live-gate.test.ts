/**
 * RA-8845 — checkout refuses a pack whose only feature cannot work.
 *
 * The Add-ons card hid Floor Plan Underlay when its feature was off, but the
 * checkout route never asked, so a stale tab or a direct request could still
 * buy an $11/month pack that unlocks nothing: the save route refuses every
 * fetched listing plan. Checkout now asks the same owner the card asks,
 * `addonFeatureLive`, before any Stripe customer or session is created.
 *
 * The listing-import env switch is set ON here on purpose: it must not be
 * enough to make the pack sellable while a fetched plan cannot be saved.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/rate-limiter", () => ({
  applyRateLimit: vi.fn(async () => null),
}));
vi.mock("@/lib/idempotency", () => ({
  withIdempotency: vi.fn(
    async (
      req: NextRequest,
      _scope: string,
      handler: (raw: string) => Promise<Response>,
    ) => handler(await req.text()),
  ),
}));

const stripeMock = vi.hoisted(() => ({
  customers: { create: vi.fn() },
  prices: { create: vi.fn() },
  checkout: { sessions: { create: vi.fn() } },
}));
vi.mock("@/lib/stripe", () => ({ stripe: stripeMock }));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: vi.fn(), updateMany: vi.fn(async () => ({ count: 1 })) },
    featureEntitlement: { findUnique: vi.fn(async () => null) },
    // No Founding Trial grant is being checked for this workspace.
    workspace: { findMany: async () => [] },
    idempotencyRecord: { findFirst: vi.fn(async () => null), findUnique: async () => null },
  },
}));

vi.mock("@/lib/workspace/provider-connections", () => ({
  getWorkspaceForUser: vi.fn(),
}));

import { POST } from "../route";
import { getServerSession } from "next-auth";
import { prisma } from "@/lib/prisma";
import { getWorkspaceForUser } from "@/lib/workspace/provider-connections";
import { FLOORPLAN_UNDERLAY_SKU } from "@/lib/billing/floorplan-underlay-addon";
import { BOOKKEEPING_ADDON } from "@/lib/billing/bookkeeping-addon";

function makeRequest(body: unknown) {
  return new NextRequest("http://localhost/api/addons/checkout", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
}

describe("POST /api/addons/checkout — a pack that cannot work is not sold (RA-8845)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("NEXT_PUBLIC_UNDERLAY_URL_IMPORT", "1");
    vi.mocked(getServerSession).mockResolvedValue({
      user: { id: "u1", email: "owner@example.com", name: "Owner" },
    } as never);
    // No Stripe customer yet, so a sale would start by creating one.
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      role: "ADMIN",
      subscriptionStatus: "ACTIVE",
      stripeCustomerId: null,
      subscriptionId: "sub_base_1",
    } as never);
    vi.mocked(getWorkspaceForUser).mockResolvedValue({
      id: "ws_1",
      name: "Acme Restoration",
    });
    stripeMock.customers.create.mockResolvedValue({ id: "cus_new" });
    stripeMock.checkout.sessions.create.mockResolvedValue({
      id: "cs_1",
      url: "https://checkout.stripe.com/x",
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("refuses Floor Plan Underlay with 409 and creates nothing in Stripe, even with the listing switch on", async () => {
    const res = await POST(makeRequest({ addonKey: FLOORPLAN_UNDERLAY_SKU }));

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error?.code).toBe("FEATURE_UNAVAILABLE");
    expect(stripeMock.customers.create).not.toHaveBeenCalled();
    expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
  });

  it("still sells a pack whose feature is live", async () => {
    const res = await POST(makeRequest({ addonKey: BOOKKEEPING_ADDON.sku }));

    expect(res.status).toBe(200);
    expect(stripeMock.checkout.sessions.create).toHaveBeenCalledTimes(1);
  });
});
