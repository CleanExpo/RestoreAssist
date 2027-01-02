/**
 * RA-6962 — reactivate-subscription correctness.
 *
 *   401         — no authenticated session.
 *   404         — no resolvable customer / no subscription.
 *   happy path  — reactivates the matched subscription with
 *                 cancel_at_period_end=false and syncs local status to ACTIVE.
 *   wrong-cust  — RA-6939 regression guard: with a stored stripeCustomerId +
 *                 subscriptionId the route acts on the user's OWN subscription
 *                 and never falls back to the shared-email customer lookup.
 *
 * Stripe, next-auth, rate-limiter and Prisma are mocked.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/rate-limiter", () => ({
  applyRateLimit: vi.fn(async () => null),
}));

const stripeMock = vi.hoisted(() => ({
  customers: { list: vi.fn() },
  subscriptions: { list: vi.fn(), update: vi.fn(), retrieve: vi.fn() },
}));
vi.mock("@/lib/stripe", () => ({ stripe: stripeMock }));

vi.mock("@/lib/prisma", () => {
  const tx = {
    user: { findUnique: vi.fn(), findFirst: vi.fn(async () => null), updateMany: vi.fn(async () => ({ count: 1 })) },
    subscriptionEvent: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []), create: vi.fn(async () => ({ id: "event_1" })) },
  };
  return { prisma: { ...tx, $transaction: (work: (client: typeof tx) => unknown) => work(tx) } };
});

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

function makeRequest() {
  return new NextRequest("http://localhost/api/reactivate-subscription", {
    method: "POST",
  });
}

describe("POST /api/reactivate-subscription", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getServerSession).mockResolvedValue({
      user: { id: "u1", email: "owner@example.com" },
    } as never);
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      stripeCustomerId: "cus_1",
      subscriptionId: "sub_1",
      subscriptionStatus: "CANCELED",
    } as never);
    stripeMock.subscriptions.update.mockImplementation(async (id: string) => sub(id));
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

  it("returns 404 when the customer has no subscription", async () => {
    vi.mocked(prisma.user.findUnique).mockResolvedValue({
      stripeCustomerId: "cus_1",
      subscriptionId: null,
    } as never);
    stripeMock.subscriptions.list.mockResolvedValue({ data: [] });

    const res = await POST(makeRequest());
    expect(res.status).toBe(404);
    expect(stripeMock.subscriptions.update).not.toHaveBeenCalled();
  });

  it("reactivates the matched subscription with cancel_at_period_end=false and syncs ACTIVE", async () => {
    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    expect(stripeMock.subscriptions.update).toHaveBeenCalledWith("sub_1", {
      cancel_at_period_end: false,
    });
    expect(prisma.user.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "u1" }),
        data: expect.objectContaining({ subscriptionStatus: "ACTIVE" }),
      }),
    );
  });

  it("never reactivates a customer or subscription found by email that names another user", async () => {
    vi.mocked(prisma.user.findUnique).mockImplementation((async ({ where }: { where: { id?: string } }) =>
      where.id
        ? { email: "owner@example.com", stripeCustomerId: null, subscriptionId: null }
        : null) as never);
    // The retrieved subscription is unowned and belongs to the found customer, so the
    // stored-subscription check passes and ONLY the email-customer guard can refuse.
    stripeMock.customers.list.mockResolvedValue({ data: [{ id: "cus_other", metadata: { userId: "u2" } }] });
    stripeMock.subscriptions.list.mockResolvedValue({ data: [{ id: "sub_other", metadata: {} }] });
    stripeMock.subscriptions.retrieve.mockResolvedValue({ id: "sub_other", customer: "cus_other", metadata: {} });
    expect((await POST(makeRequest())).status).toBe(403);

    // An unowned customer whose subscription names another user is refused as well; again
    // the retrieve passes, so only the email-subscription guard can refuse.
    stripeMock.customers.list.mockResolvedValue({ data: [{ id: "cus_x", metadata: {} }] });
    stripeMock.subscriptions.list.mockResolvedValue({ data: [sub("sub_other", { customer: "cus_x", metadata: { userId: "u2" } })] });
    stripeMock.subscriptions.retrieve.mockResolvedValue({ id: "sub_other", customer: "cus_x", metadata: {} });
    expect((await POST(makeRequest())).status).toBe(403);

    expect(stripeMock.subscriptions.update).not.toHaveBeenCalled();
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
  });

  it("never reactivates a STORED subscription that names another user or belongs to another customer", async () => {
    stripeMock.subscriptions.retrieve.mockResolvedValue({ id: "sub_1", customer: "cus_1", metadata: { userId: "u2" } });
    expect((await POST(makeRequest())).status).toBe(403);
    stripeMock.subscriptions.retrieve.mockResolvedValue({ id: "sub_1", customer: "cus_other", metadata: {} });
    expect((await POST(makeRequest())).status).toBe(403);
    expect(stripeMock.subscriptions.update).not.toHaveBeenCalled();
    expect(prisma.user.updateMany).not.toHaveBeenCalled();
  });

  it("uses the stored customer + subscription id and never the shared-email lookup (RA-6939)", async () => {
    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    expect(stripeMock.customers.list).not.toHaveBeenCalled();
    expect(stripeMock.subscriptions.list).not.toHaveBeenCalled();
    expect(stripeMock.subscriptions.update).toHaveBeenCalledWith("sub_1", {
      cancel_at_period_end: false,
    });
  });

  const holds = (subscriptionId: string | null) =>
    vi.mocked(prisma.user.findUnique).mockResolvedValue({ stripeCustomerId: "cus_1", subscriptionId } as never);

  it.each([
    ["no plan is on file", null],
    ["the seat itself is on file as the plan", "sub_seat"],
  ])("takes up the plan and never a newer seat, when %s", async (_what, onFile) => {
    holds(onFile);
    stripeMock.subscriptions.retrieve.mockImplementation(async (id: string) => (id === "sub_seat" ? seat(id) : sub(id)));
    stripeMock.subscriptions.list.mockResolvedValue({ data: [seat("sub_seat"), sub("sub_plan")], has_more: false });
    expect((await POST(makeRequest())).status).toBe(200);
    expect(stripeMock.subscriptions.update.mock.calls).toEqual([["sub_plan", { cancel_at_period_end: false }]]);
  });

  it("finds a plan that is not on Stripe's first page", async () => {
    holds(null);
    stripeMock.subscriptions.list.mockImplementation(async ({ starting_after }: { starting_after?: string }) =>
      starting_after === "sub_seat"
        ? { data: [sub("sub_plan")], has_more: false }
        : { data: [seat("sub_seat")], has_more: true },
    );
    expect((await POST(makeRequest())).status).toBe(200);
    expect(stripeMock.subscriptions.update).toHaveBeenCalledWith("sub_plan", { cancel_at_period_end: false });
  });

  it("changes nothing for an account that has only seats", async () => {
    holds(null);
    stripeMock.subscriptions.list.mockResolvedValue({ data: [seat("sub_seat")], has_more: false });
    expect((await POST(makeRequest())).status).toBe(404);
    expect(stripeMock.subscriptions.update).not.toHaveBeenCalled();
  });
});
