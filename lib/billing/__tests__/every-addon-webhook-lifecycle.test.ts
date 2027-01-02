/**
 * RA-9086 gap 3: every real add-on SKU, not a fixture, through the Stripe
 * webhook's subscription handler.
 *
 * The registry-generic test (registry-addon-entitlement.test.ts) proves the
 * handler is data-driven, using a fictional SKU. It cannot catch a fault in the
 * real registry: a pack missing from it, or two packs stamped with the same
 * Stripe marker (the reverse lookup then grants the first match, so a customer
 * who bought one pack is given another). This test walks every SKU in
 * ADDON_SKUS with the metadata the checkout route stamps on the subscription
 * (app/api/addons/checkout/route.ts, subscription_data.metadata) and asserts:
 *
 *   - the SKU has a registry entry with a unique subscription marker;
 *   - an active subscription grants exactly that SKU for the buyer's workspace;
 *   - a cancelled subscription revokes exactly that SKU.
 *
 * The expected SKU comes from ADDON_SKUS (the Prisma enum mirror), never from
 * the registry under test.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import type Stripe from "stripe";

vi.mock("@/lib/prisma", () => ({
  prisma: {
    featureEntitlement: {
      upsert: vi.fn(),
      updateMany: vi.fn(async () => ({ count: 1 })),
      create: vi.fn(),
      createMany: vi.fn(async () => ({ count: 1 })),
      findUnique: vi.fn(),
    },
    user: { update: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn() },
    subscriptionEvent: { create: vi.fn() },
    stripeWebhookEvent: { create: vi.fn(), updateMany: vi.fn() },
  },
}));

vi.mock("@/lib/stripe", () => ({
  stripe: { subscriptions: { retrieve: vi.fn(), list: vi.fn() } },
}));

vi.mock("next/headers", () => ({
  headers: vi.fn().mockResolvedValue(new Map([["stripe-signature", "sig"]])),
}));

vi.mock("@/lib/billing/subscription-event", () => ({
  recordSubscriptionEvent: vi.fn(async () => ({ kind: "recorded" })),
}));

process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_secret";

import { prisma } from "@/lib/prisma";
import { stripe } from "@/lib/stripe";
import { ADDON_SKUS } from "@/lib/entitlements/types";
import { RECURRING_ADDONS } from "@/lib/billing/addon-registry";
import { handleRecurringAddonSubscription } from "@/app/api/webhooks/stripe/route";

type Mocked = { mock: { calls: unknown[][] } } & ((...a: unknown[]) => unknown);
const fe = (
  prisma as unknown as {
    featureEntitlement: { upsert: Mocked; updateMany: Mocked; create: Mocked; createMany: Mocked };
  }
).featureEntitlement;

const WORKSPACE = "ws_every_addon";

function subscriptionFor(
  sku: string,
  status: Stripe.Subscription.Status,
): Stripe.Subscription {
  const descriptor = RECURRING_ADDONS[sku];
  return {
    id: `sub_${sku.toLowerCase()}`,
    status,
    customer: "cus_every_addon",
    // Exactly what the checkout route stamps on subscription_data.metadata.
    metadata: {
      type: descriptor.subscriptionType,
      sku: descriptor.sku,
      workspaceId: WORKSPACE,
      userId: "u_every_addon",
    },
    items: { data: [{ price: { id: `price_${sku.toLowerCase()}` }, quantity: 2 }] },
  } as unknown as Stripe.Subscription;
}

/** Every (workspace, sku, active) the handler wrote, whichever write path it took. */
function writes(): Array<{ sku: string; workspaceId: string; active: boolean }> {
  const out: Array<{ sku: string; workspaceId: string; active: boolean }> = [];
  for (const [arg] of fe.upsert.mock.calls as Array<[Record<string, any>]>) {
    out.push({
      sku: arg.where.workspaceId_sku.sku,
      workspaceId: arg.where.workspaceId_sku.workspaceId,
      active: arg.update.active,
    });
  }
  for (const [arg] of fe.updateMany.mock.calls as Array<[Record<string, any>]>) {
    out.push({ sku: arg.where.sku, workspaceId: arg.where.workspaceId, active: arg.data.active });
  }
  for (const [arg] of fe.create.mock.calls as Array<[Record<string, any>]>) {
    out.push({ sku: arg.data.sku, workspaceId: arg.data.workspaceId, active: arg.data.active });
  }
  for (const [arg] of fe.createMany.mock.calls as Array<[Record<string, any>]>) {
    for (const row of arg.data) out.push({ sku: row.sku, workspaceId: row.workspaceId, active: row.active });
  }
  return out;
}

/** The event, while Stripe still says the same: seats are read from it again. */
async function deliver(sku: string, status: Stripe.Subscription.Status) {
  const event = subscriptionFor(sku, status);
  vi.mocked(stripe.subscriptions.retrieve).mockResolvedValue(event as never);
  vi.mocked(stripe.subscriptions.list).mockResolvedValue({ data: [] } as never);
  return handleRecurringAddonSubscription(event);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("every add-on SKU through the Stripe subscription webhook (RA-9086)", () => {
  it("covers all nine sellable SKUs", () => {
    expect([...ADDON_SKUS].sort()).toEqual(
      [
        "AI_COPILOT",
        "BOOKKEEPING",
        "CLIENT_COMMS",
        "CLIENT_EDUCATION",
        "FLOORPLAN_UNDERLAY",
        "PAYMENTS",
        "SERVICE_CRM",
        "TECHNICIAN_SEATS",
        "VOICE",
      ].sort(),
    );
  });

  it("gives every SKU a registry entry with a Stripe marker no other pack uses", () => {
    const markers = new Map<string, string[]>();
    for (const sku of ADDON_SKUS) {
      const descriptor = RECURRING_ADDONS[sku];
      expect(descriptor, `${sku} has no registry entry`).toBeDefined();
      expect(descriptor.sku).toBe(sku);
      expect(descriptor.subscriptionType).toMatch(/\S/);
      markers.set(descriptor.subscriptionType, [
        ...(markers.get(descriptor.subscriptionType) ?? []),
        sku,
      ]);
    }
    const shared = [...markers.entries()].filter(([, skus]) => skus.length > 1);
    expect(shared, "packs sharing one Stripe marker").toEqual([]);
  });

  it.each([...ADDON_SKUS])("grants %s, and only %s, when its subscription is active", async (sku) => {
    expect(RECURRING_ADDONS[sku], `${sku} has no registry entry`).toBeDefined();
    const handled = await deliver(sku, "active");
    expect(handled).toBe(true);
    expect(writes()).toEqual([{ sku, workspaceId: WORKSPACE, active: true }]);
  });

  it.each([...ADDON_SKUS])("revokes %s, and only %s, when its subscription is cancelled", async (sku) => {
    expect(RECURRING_ADDONS[sku], `${sku} has no registry entry`).toBeDefined();
    const handled = await deliver(sku, "canceled");
    expect(handled).toBe(true);
    expect(writes()).toEqual([{ sku, workspaceId: WORKSPACE, active: false }]);
  });
});
