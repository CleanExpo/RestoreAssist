/**
 * RA-6962 — cancel-subscription correctness.
 *
 *   401         — no authenticated session.
 *   404         — no resolvable customer / no active subscription.
 *   happy path  — cancels the matched subscription with cancel_at_period_end=true
 *                 and leaves the local status alone (RA-8430): the plan stays
 *                 live until the period ends, so the webhook and the sync
 *                 routes own the status.
 *   wrong-cust  — RA-6939 regression guard: with a stored stripeCustomerId +
 *                 subscriptionId the route acts on the user's OWN subscription
 *                 and never falls back to the shared-email customer lookup, so a
 *                 shared email cannot cancel another customer's subscription.
 *
 * Stripe, next-auth, CSRF, rate-limiter, idempotency and Prisma are mocked.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/csrf", () => ({ validateCsrf: vi.fn(() => null) }));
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
  customers: { list: vi.fn() },
  subscriptions: { list: vi.fn(), update: vi.fn(), retrieve: vi.fn() },
}));
vi.mock("@/lib/stripe", () => ({ stripe: stripeMock }));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: vi.fn(), update: vi.fn() },
    cancellationFeedback: { create: vi.fn() },
  },
}));

import { POST } from "../route";
import { getServerSession } from "next-auth";
import { prisma } from "@/lib/prisma";
import { PRICING_CONFIG } from "@/lib/pricing";

/** A subscription as Stripe lists it. */
const sub = (id: string, more: Record<string, unknown> = {}) => ({
  id,
  customer: "cus_1",
  status: "active",
  created: 1,
  metadata: {},
  items: { data: [{ price: { id: PRICING_CONFIG.prices.monthly } }] },
  ...more,
});
const seat = (id: string, more: Record<string, unknown> = {}) =>
  sub(id, {
    created: 9,
    metadata: { type: "technician_seats_addon", sku: "TECHNICIAN_SEATS", userId: "u1" },
    items: { data: [{ price: { id: "price_seat" } }] },
    ...more,
  });

function makeRequest(body: unknown = {}) {
  return new NextRequest("http://localhost/api/cancel-subscription", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
}

describe("POST /api/cancel-subscription", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getServerSession).mockResolvedValue({
      user: { id: "u1", email: "owner@example.com" },
    } as never);
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      stripeCustomerId: "cus_1",
      subscriptionId: "sub_1",
    } as never);
    vi.mocked(prisma.user.update).mockResolvedValue({} as never);
    stripeMock.subscriptions.update.mockResolvedValue({ id: "sub_1" });
    stripeMock.subscriptions.retrieve.mockImplementation(async (id: string) => sub(id));
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("returns 401 when there is no session", async () => {
    vi.mocked(getServerSession).mockResolvedValue(null as never);
    const res = await POST(makeRequest());
    expect(res.status).toBe(401);
    expect(stripeMock.subscriptions.update).not.toHaveBeenCalled();
  });

  it("returns 404 when no Stripe customer can be resolved", async () => {
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      stripeCustomerId: null,
      subscriptionId: null,
    } as never);
    stripeMock.customers.list.mockResolvedValue({ data: [] });

    const res = await POST(makeRequest());
    expect(res.status).toBe(404);
    expect(stripeMock.subscriptions.update).not.toHaveBeenCalled();
  });

  it("returns 404 when the customer has no active subscription", async () => {
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      stripeCustomerId: "cus_1",
      subscriptionId: null,
    } as never);
    stripeMock.subscriptions.list.mockResolvedValue({ data: [] });

    const res = await POST(makeRequest());
    expect(res.status).toBe(404);
    expect(stripeMock.subscriptions.update).not.toHaveBeenCalled();
  });

  it("cancels the matched subscription with cancel_at_period_end=true", async () => {
    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    expect(stripeMock.subscriptions.update).toHaveBeenCalledWith("sub_1", {
      cancel_at_period_end: true,
    });
  });

  it("keeps a still-paying user's status when the cancel is only scheduled (RA-8430)", async () => {
    // Stripe keeps the plan live until the period ends. If the follow-up
    // sync fails and the webhook is late, a CANCELED write here locks a
    // paid-up owner out of paid features and the dashboard, and the
    // reconcile cron never looks at CANCELED rows to repair it.
    const res = await POST(makeRequest({ reason: "too_expensive" }));
    expect(res.status).toBe(200);
    expect(stripeMock.subscriptions.update).toHaveBeenCalledTimes(1);
    for (const [arg] of vi.mocked(prisma.user.update).mock.calls) {
      expect(
        (arg as { data?: { subscriptionStatus?: unknown } }).data
          ?.subscriptionStatus,
      ).toBeUndefined();
    }
  });

  it("uses the stored customer + subscription id and never the shared-email lookup (RA-6939)", async () => {
    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    // Stored ids present -> no email-based customer/subscription resolution.
    expect(stripeMock.customers.list).not.toHaveBeenCalled();
    expect(stripeMock.subscriptions.list).not.toHaveBeenCalled();
    expect(stripeMock.subscriptions.update).toHaveBeenCalledWith("sub_1", {
      cancel_at_period_end: true,
    });
  });

  const holds = (subscriptionId: string | null) =>
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ stripeCustomerId: "cus_1", subscriptionId } as never);

  it.each([
    ["no plan is on file", null],
    ["the seat itself is on file as the plan", "sub_seat"],
  ])("cancels the plan and never a newer seat, when %s", async (_what, onFile) => {
    holds(onFile);
    stripeMock.subscriptions.retrieve.mockImplementation(async (id: string) => (id === "sub_seat" ? seat(id) : sub(id)));
    stripeMock.subscriptions.list.mockResolvedValue({ data: [seat("sub_seat"), sub("sub_plan")], has_more: false });
    expect((await POST(makeRequest())).status).toBe(200);
    expect(stripeMock.subscriptions.update.mock.calls).toEqual([["sub_plan", { cancel_at_period_end: true }]]);
  });

  it("finds a plan that is not on Stripe's first page", async () => {
    holds(null);
    stripeMock.subscriptions.list.mockImplementation(async ({ starting_after }: { starting_after?: string }) =>
      starting_after === "sub_seat"
        ? { data: [sub("sub_plan")], has_more: false }
        : { data: [seat("sub_seat")], has_more: true },
    );
    expect((await POST(makeRequest())).status).toBe(200);
    expect(stripeMock.subscriptions.update).toHaveBeenCalledWith("sub_plan", { cancel_at_period_end: true });
  });

  it("changes nothing for an account that has only seats", async () => {
    holds(null);
    stripeMock.subscriptions.list.mockResolvedValue({ data: [seat("sub_seat")], has_more: false });
    expect((await POST(makeRequest())).status).toBe(404);
    expect(stripeMock.subscriptions.update).not.toHaveBeenCalled();
  });

  it("never cancels a stored subscription, or a customer found by email, that names another user", async () => {
    stripeMock.subscriptions.retrieve.mockResolvedValue(sub("sub_1", { metadata: { userId: "u2" } }));
    expect((await POST(makeRequest())).status).toBe(404);
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ stripeCustomerId: null, subscriptionId: null } as never);
    stripeMock.customers.list.mockResolvedValue({ data: [{ id: "cus_2", metadata: { userId: "u2" } }] });
    expect((await POST(makeRequest())).status).toBe(404);
    expect(stripeMock.subscriptions.update).not.toHaveBeenCalled();
  });
});
