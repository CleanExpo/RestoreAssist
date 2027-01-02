/**
 * RA-6929/6930/6931 — create-checkout-session correctness.
 *
 * A1 (b): a client-supplied priceId outside the server allowlist is rejected
 *         400 and NO Stripe price/session is created.
 * A1 (a): the valid allowlisted monthly price creates a session.
 * E1:     a customer with a live Stripe subscription (regardless of the
 *         drifted local subscriptionStatus) is blocked 409 and routed to the
 *         billing portal — no second subscription is created.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { PRICING_CONFIG } from "@/lib/pricing";

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/csrf", () => ({ validateCsrf: vi.fn(() => null) }));
vi.mock("@/lib/rate-limiter", () => ({
  applyRateLimit: vi.fn(async () => null),
}));
vi.mock("@/lib/ios-billing-guard", () => ({
  rejectIfIOSCapacitor: vi.fn(() => null),
}));
// Idempotency wrapper: pass through, invoking the handler with the raw body.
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
  checkout: { sessions: { create: vi.fn() } },
  prices: { create: vi.fn(), retrieve: vi.fn() },
  products: { update: vi.fn(), retrieve: vi.fn() },
  subscriptions: { list: vi.fn() },
  billingPortal: { sessions: { create: vi.fn() } },
}));
vi.mock("@/lib/stripe", () => ({ stripe: stripeMock }));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: vi.fn(), update: vi.fn() },
    workspace: { findMany: vi.fn(async () => []) },
  },
}));

import { POST } from "../route";
import { getServerSession } from "next-auth";
import { prisma } from "@/lib/prisma";
import { getRecurringAddonBySubscriptionType } from "@/lib/billing/addon-registry";

const MONTHLY = PRICING_CONFIG.prices.monthly;

function makeRequest(body: unknown) {
  return new NextRequest("http://localhost/api/create-checkout-session", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
}

describe("POST /api/create-checkout-session", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getServerSession).mockResolvedValue({
      user: { id: "u1", email: "owner@example.com", name: "Owner" },
    } as never);
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      stripeCustomerId: "cus_123",
    } as never);
    stripeMock.subscriptions.list.mockResolvedValue({ data: [] });
    stripeMock.prices.retrieve.mockResolvedValue({
      id: MONTHLY,
      currency: "aud",
      unit_amount: 9900,
      product: {
        id: "prod_monthly",
        statement_descriptor: "RESTOREASSIST",
      },
    });
    stripeMock.products.update.mockResolvedValue({ id: "prod_monthly" });
    stripeMock.checkout.sessions.create.mockResolvedValue({
      id: "cs_test_123",
      url: "https://stripe.test/cs_123",
    });
    stripeMock.billingPortal.sessions.create.mockResolvedValue({
      url: "https://stripe.test/portal_123",
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("A1(b): rejects an unknown priceId 400 and creates no Stripe price/session", async () => {
    const res = await POST(makeRequest({ priceId: "price_hacker_crafted" }));
    expect(res.status).toBe(400);
    expect(stripeMock.prices.create).not.toHaveBeenCalled();
    expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it("resolves plan:monthly to the server Stripe price (client-safe body)", async () => {
    const res = await POST(makeRequest({ plan: "monthly" }));
    expect(res.status).toBe(200);
    expect(stripeMock.checkout.sessions.create).toHaveBeenCalledWith(
      expect.objectContaining({
        line_items: [{ price: MONTHLY, quantity: 1 }],
      }),
    );
  });

  it("maps the client MONTHLY_PLAN placeholder to the configured Stripe price", async () => {
    // Browser bundles cannot read STRIPE_PRICE_MONTHLY; pricing.ts falls back
    // to this string. Server must not reject it as an unknown plan.
    const res = await POST(makeRequest({ priceId: "MONTHLY_PLAN" }));
    expect(res.status).toBe(200);
    expect(stripeMock.checkout.sessions.create).toHaveBeenCalledWith(
      expect.objectContaining({
        line_items: [{ price: MONTHLY, quantity: 1 }],
      }),
    );
  });

  it("A1(a): the allowlisted monthly price creates a subscription session", async () => {
    const res = await POST(makeRequest({ priceId: MONTHLY }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.url).toBe("https://stripe.test/cs_123");
    expect(stripeMock.checkout.sessions.create).toHaveBeenCalledTimes(1);
    // No dynamic price is ever created.
    expect(stripeMock.prices.create).not.toHaveBeenCalled();
    // AC8 — AU GST handling on the subscription checkout path.
    expect(stripeMock.checkout.sessions.create).toHaveBeenCalledWith(
      expect.objectContaining({
        automatic_tax: { enabled: true },
        tax_id_collection: { enabled: true },
      }),
    );
  });

  it("RA-7541: AU session pins AUD, disables Adaptive Pricing, and brands RestoreAssist", async () => {
    const res = await POST(makeRequest({ plan: "monthly" }));
    expect(res.status).toBe(200);
    expect(stripeMock.prices.retrieve).toHaveBeenCalledWith(MONTHLY, {
      expand: ["product"],
    });
    expect(stripeMock.checkout.sessions.create).toHaveBeenCalledWith(
      expect.objectContaining({
        currency: "aud",
        locale: "en",
        adaptive_pricing: { enabled: false },
        branding_settings: { display_name: "RestoreAssist" },
        line_items: [{ price: MONTHLY, quantity: 1 }],
        custom_text: {
          submit: {
            message: expect.stringMatching(/\$99 AUD/),
          },
        },
        subscription_data: expect.objectContaining({
          description: "RestoreAssist Monthly Plan",
        }),
        cancel_url: expect.stringContaining("/billing/upgrade?cancelled=1"),
      }),
    );
    const arg = stripeMock.checkout.sessions.create.mock.calls[0][0] as {
      branding_settings: { display_name: string };
    };
    expect(arg.branding_settings.display_name).not.toMatch(/CARSI/i);
  });

  it("RA-7541: NZ org still charges the AUD catalog (en-NZ copy only)", async () => {
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      stripeCustomerId: "cus_123",
      organization: { country: "NZ" },
    } as never);
    const res = await POST(makeRequest({ plan: "monthly" }));
    expect(res.status).toBe(200);
    expect(stripeMock.checkout.sessions.create).toHaveBeenCalledWith(
      expect.objectContaining({
        currency: "aud",
        locale: "en",
        adaptive_pricing: { enabled: false },
      }),
    );
  });

  it("RA-7541: rejects a USD / $73.85 Price and creates no session", async () => {
    stripeMock.prices.retrieve.mockResolvedValue({
      id: MONTHLY,
      currency: "usd",
      unit_amount: 7385,
      product: { id: "prod_monthly" },
    });
    const res = await POST(makeRequest({ plan: "monthly" }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.code).toBe("VALIDATION");
    expect(body.error.message).toMatch(/usd/i);
    expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
    expect(stripeMock.products.update).not.toHaveBeenCalled();
  });

  it("RA-7541: patches a CARSI Product statement descriptor to RESTOREASSIST", async () => {
    stripeMock.prices.retrieve.mockResolvedValue({
      id: MONTHLY,
      currency: "aud",
      unit_amount: 9900,
      product: {
        id: "prod_monthly",
        statement_descriptor: "CARSI PTY LTD",
      },
    });
    const res = await POST(makeRequest({ plan: "monthly" }));
    expect(res.status).toBe(200);
    expect(stripeMock.products.update).toHaveBeenCalledWith("prod_monthly", {
      statement_descriptor: "RESTOREASSIST",
    });
  });

  it("RA-7541: stamps AU locale + country on a newly created Stripe customer", async () => {
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      stripeCustomerId: null,
      organization: { country: "AU" },
    } as never);
    stripeMock.customers.create.mockResolvedValue({ id: "cus_new" });
    vi.mocked(prisma.user.update).mockResolvedValue({} as never);
    const res = await POST(makeRequest({ plan: "monthly" }));
    expect(res.status).toBe(200);
    expect(stripeMock.customers.create).toHaveBeenCalledWith(
      expect.objectContaining({
        preferred_locales: ["en-AU"],
        address: { country: "AU" },
      }),
    );
  });

  it.each(["technician_seats_addon", "bookkeeping_addon", "voice_addon"])(
    "a paid add-on (%s) is not a plan, so the monthly plan can still be bought",
    async (type) => {
      expect(getRecurringAddonBySubscriptionType(type)).toBeDefined();
      stripeMock.subscriptions.list.mockResolvedValue({
        data: [{ status: "active", metadata: { type } }],
      });
      expect((await POST(makeRequest({ plan: "monthly" }))).status).toBe(200);
      expect(stripeMock.checkout.sessions.create).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    { plan: "" },
    { plan: null },
    { plan: 0 },
    { priceId: "" },
    { plan: "monthly", priceId: "price_hacker" },
  ])(
    "refuses a blank or invalid plan choice: %j",
    async (body) => {
      expect((await POST(makeRequest(body as never))).status).toBe(400);
      expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
    },
  );

  it("finds a live plan on a later page of the customer's subscriptions", async () => {
    stripeMock.subscriptions.list.mockImplementation(async (args: { starting_after?: string }) =>
      args.starting_after === "sub_addon"
        ? { data: [{ id: "sub_plan", status: "active", metadata: {} }], has_more: false }
        : {
            data: [{ id: "sub_addon", status: "active", metadata: { type: "voice_addon" } }],
            has_more: true,
          },
    );
    expect((await POST(makeRequest({ plan: "monthly" }))).status).toBe(409);
    expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
  });

  const voice = { id: "sub_addon", status: "active", metadata: { type: "voice_addon" } };
  it.each(
    ["past_due", "unpaid", "paused", "incomplete"].flatMap((status) => [
      [status, "alone", [[{ id: "sub_plan", status, metadata: {} }]]],
      [status, "with an add-on", [[voice, { id: "sub_plan", status, metadata: {} }]]],
      [status, "on a later page", [[voice], [{ id: "sub_plan", status, metadata: {} }]]],
    ]) as [string, string, unknown[][]][],
  )("sends a customer whose plan is %s (%s) to billing, not to a second plan", async (_s, _w, pages) => {
    stripeMock.subscriptions.list.mockImplementation(async (args: { starting_after?: string }) => {
      const page = args.starting_after ? 1 : 0;
      return { data: pages[page], has_more: page + 1 < pages.length };
    });
    const res = await POST(makeRequest({ plan: "monthly" }));
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body).toMatchObject({ portalRequired: true, url: "https://stripe.test/portal_123" });
    expect(body.error).toContain("isn't active right now");
    expect(body.error).not.toContain("payment");
    expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it("gives a next step when billing cannot be opened for a paused plan", async () => {
    stripeMock.subscriptions.list.mockResolvedValue({
      data: [{ id: "sub_plan", status: "paused", metadata: {} }],
    });
    stripeMock.billingPortal.sessions.create.mockRejectedValueOnce(new Error("portal down"));
    const res = await POST(makeRequest({ plan: "monthly" }));
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.url).toBeNull();
    expect(body.error).toContain("try again shortly, or contact support");
  });

  it.each(["canceled", "incomplete_expired"])("sells a plan again after one that is %s", async (status) => {
    stripeMock.subscriptions.list.mockResolvedValue({ data: [{ id: "sub_old", status, metadata: {} }] });
    expect((await POST(makeRequest({ plan: "monthly" }))).status).toBe(200);
  });

  it("answers in plain words when the grant check itself fails", async () => {
    vi.mocked(prisma.workspace.findMany).mockRejectedValueOnce(new Error("db down"));
    const res = await POST(makeRequest({ plan: "monthly" }));
    expect(res.status).toBe(500);
    expect(JSON.stringify(await res.json())).not.toContain("db down");
  });

  it("E1: blocks a second subscription (409) and returns the portal URL when a live Stripe sub exists", async () => {
    stripeMock.subscriptions.list.mockResolvedValue({
      data: [{ status: "active" }],
    });
    const res = await POST(makeRequest({ priceId: MONTHLY }));
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.portalRequired).toBe(true);
    expect(body.url).toBe("https://stripe.test/portal_123");
    // Critically: no second subscription session was created.
    expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
  });

  it("a live technician seat does not block buying the plan", async () => {
    stripeMock.subscriptions.list.mockResolvedValue({
      data: [{ status: "active", metadata: { type: "technician_seats_addon" } }],
    });
    const res = await POST(makeRequest({ priceId: MONTHLY }));
    expect(res.status).not.toBe(409);
    expect(stripeMock.checkout.sessions.create).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["by its SKU", { metadata: { sku: "TECHNICIAN_SEATS" } }, false],
    ["by its product", { metadata: {} }, false],
    ["by nothing at all", { metadata: {} }, true],
  ])("a live subscription known %s blocks only when it is a plan", async (_what, more, isPlan) => {
    stripeMock.products.retrieve.mockResolvedValue({
      id: "prod_1",
      metadata: isPlan ? {} : { sku: "TECHNICIAN_SEATS" },
    });
    stripeMock.subscriptions.list.mockResolvedValue({
      data: [{ id: "sub_1", status: "active", items: { data: [{ price: { id: "price_1", product: "prod_1" } }] }, ...more }],
    });
    expect((await POST(makeRequest({ priceId: MONTHLY }))).status === 409).toBe(isPlan);
    expect(stripeMock.checkout.sessions.create).toHaveBeenCalledTimes(isPlan ? 0 : 1);
  });

  it("E1: a trialing Stripe sub also blocks (local status may be drifted)", async () => {
    stripeMock.subscriptions.list.mockResolvedValue({
      data: [{ status: "trialing" }],
    });
    const res = await POST(makeRequest({ priceId: MONTHLY }));
    expect(res.status).toBe(409);
    expect(stripeMock.checkout.sessions.create).not.toHaveBeenCalled();
  });
});
