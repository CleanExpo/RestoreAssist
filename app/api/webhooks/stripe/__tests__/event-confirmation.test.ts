/**
 * RA-8860 — the platform webhook acts only on the copy of an event retrieved
 * from Stripe after the signature check.
 *
 * Uses the real Stripe SDK (real signature check, real request building and
 * real error classes) over a stubbed fetch, so no network is used. Only Prisma,
 * email and next/headers are mocked.
 *
 * Mutation check: act on the posted body, write before retrieving, or treat a
 * failed retrieval as success, and the cases below fail.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const net = vi.hoisted(() => ({ fetch: vi.fn(), signature: "" }));

vi.mock("@/lib/stripe", async () => {
  const Stripe = (await import("stripe")).default;
  const { STRIPE_API_VERSION } =
    await vi.importActual<typeof import("@/lib/stripe")>("@/lib/stripe");
  // Placeholder key: every request goes to the stubbed fetch below.
  return {
    STRIPE_API_VERSION,
    stripe: new Stripe("sk_test_not_a_real_key", {
      apiVersion: STRIPE_API_VERSION,
      typescript: true,
      httpClient: Stripe.createFetchHttpClient(net.fetch as typeof fetch),
    }),
  };
});

vi.mock("@/lib/prisma", () => {
  const prisma = {
    stripeWebhookEvent: {
      create: vi.fn(),
      findUnique: vi.fn(),
      updateMany: vi.fn(),
    },
    user: {
      findFirst: vi.fn(),
      findUnique: vi.fn(),
      findMany: vi.fn(async (): Promise<unknown[]> => []),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    userInvite: { updateMany: vi.fn() },
    $transaction: async (run: (tx: unknown) => unknown): Promise<unknown> => run(prisma),
  };
  return { prisma };
});
vi.mock("@/lib/billing/subscription-receipt", () => ({ queueReceipt: vi.fn(), sendReceipt: vi.fn() }));
vi.mock("next/headers", () => ({
  headers: vi.fn(async () => new Map([["stripe-signature", net.signature]])),
}));

process.env.STRIPE_WEBHOOK_SECRET = "whsec_platform_fixture";

import Stripe from "stripe";
import { prisma } from "@/lib/prisma";
import { STRIPE_API_VERSION } from "@/lib/stripe";
import { POST } from "../route";

const signer = new Stripe("sk_test_not_a_real_key", {
  apiVersion: STRIPE_API_VERSION,
});

type Json = Record<string, unknown>;

function customerEvent(email: string, over: Json = {}): Json {
  return {
    id: "evt_confirm_1",
    object: "event",
    api_version: STRIPE_API_VERSION,
    livemode: false,
    type: "customer.updated",
    data: { object: { id: "cus_1", object: "customer", email } },
    ...over,
  };
}

function stripeAnswers(body: Json, status = 200) {
  net.fetch.mockImplementation(
    async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      }),
  );
}

function deliver(event: Json, secret = "whsec_platform_fixture") {
  const body = JSON.stringify(event);
  net.signature = signer.webhooks.generateTestHeaderString({
    payload: body,
    secret,
  });
  return POST(
    new NextRequest("http://localhost/api/webhooks/stripe", {
      method: "POST",
      body,
      headers: { "stripe-signature": net.signature },
    }),
  );
}

function expectNothingWritten() {
  for (const fn of [
    prisma.stripeWebhookEvent.create,
    prisma.stripeWebhookEvent.updateMany,
    prisma.user.update,
    prisma.user.updateMany,
  ]) {
    expect(fn).not.toHaveBeenCalled();
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  net.fetch.mockReset();
  vi.mocked(prisma.stripeWebhookEvent.create).mockResolvedValue({} as never);
  vi.mocked(prisma.stripeWebhookEvent.updateMany).mockResolvedValue({ count: 1 });
  vi.mocked(prisma.user.updateMany).mockResolvedValue({ count: 1 });
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

describe("platform webhook — event confirmation (RA-8860)", () => {
  it("retrieves the event by id before the first write, then processes it", async () => {
    stripeAnswers(customerEvent("owner@example.com"));
    const res = await deliver(customerEvent("owner@example.com"));

    expect(res.status).toBe(200);
    expect(net.fetch).toHaveBeenCalledTimes(1);
    const [url, init] = net.fetch.mock.calls[0];
    expect(String(url)).toMatch(/\/v1\/events\/evt_confirm_1$/);
    expect(init.method).toBe("GET");
    expect(new Headers(init.headers).get("stripe-account")).toBeNull();
    expect(net.fetch.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(prisma.stripeWebhookEvent.create).mock.invocationCallOrder[0],
    );
    expect(prisma.user.updateMany).toHaveBeenCalledTimes(1);
  });

  it("acts on and records Stripe's copy, not the posted body", async () => {
    stripeAnswers(customerEvent("stripe-copy@example.com"));
    const res = await deliver(
      customerEvent("posted@example.com", { type: "customer.subscription.deleted" }),
    );

    expect(res.status).toBe(200);
    expect(prisma.user.updateMany).toHaveBeenCalledWith({
      where: { stripeCustomerId: "cus_1" },
      data: { email: "stripe-copy@example.com" },
    });
    expect(prisma.user.findFirst).not.toHaveBeenCalled();
    const recorded = vi.mocked(prisma.stripeWebhookEvent.create).mock.calls[0][0];
    expect(recorded.data.eventType).toBe("customer.updated");
    expect(recorded.data.eventData).toContain("stripe-copy@example.com");
    expect(recorded.data.eventData).not.toContain("posted@example.com");
  });

  it("ties older accepted invites to the account before its address changes (RA-9291)", async () => {
    vi.mocked(prisma.user.findMany).mockResolvedValueOnce([
      { id: "u1", email: "Old@example.com", createdAt: new Date("2026-02-01T00:00:00Z") },
    ] as never);
    stripeAnswers(customerEvent("new@example.com"));
    expect((await deliver(customerEvent("new@example.com"))).status).toBe(200);

    expect(prisma.userInvite.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ acceptedUserId: null, email: "old@example.com" }),
      data: { acceptedUserId: "u1" },
    });
    expect(
      vi.mocked(prisma.userInvite.updateMany).mock.invocationCallOrder[0],
    ).toBeLessThan(vi.mocked(prisma.user.updateMany).mock.invocationCallOrder[0]);
  });

  it("refuses an event Stripe does not have, writing nothing", async () => {
    stripeAnswers(
      { error: { type: "invalid_request_error", code: "resource_missing", message: "No such event" } },
      404,
    );
    const res = await deliver(customerEvent("posted@example.com"));

    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toBe("Event not found at Stripe");
    expectNothingWritten();
  });

  it.each([
    [401, { type: "invalid_request_error", message: "refused" }],
    [403, { type: "invalid_request_error", code: "account_invalid", message: "refused" }],
    [429, { type: "invalid_request_error", code: "rate_limit", message: "slow down" }],
    [500, { type: "api_error", message: "unavailable" }],
  ])("answers a retryable 503 when Stripe answers %i, writing nothing", async (status, error) => {
    stripeAnswers({ error }, status);
    const res = await deliver(customerEvent("posted@example.com"));

    expect(res.status).toBe(503);
    expect((await res.json()).error.code).toBe("UPSTREAM_FAILED");
    expectNothingWritten();
  });

  it("answers a retryable 503 when Stripe cannot be reached, writing nothing", async () => {
    net.fetch.mockRejectedValue(new TypeError("fetch failed"));
    const res = await deliver(customerEvent("posted@example.com"));

    expect(res.status).toBe(503);
    expectNothingWritten();
  });

  it("answers a retryable 503 when the answer is for a different event", async () => {
    stripeAnswers(customerEvent("other@example.com", { id: "evt_other" }));
    const res = await deliver(customerEvent("posted@example.com"));

    expect(res.status).toBe(503);
    expectNothingWritten();
  });

  it("answers a retryable 503 when Stripe's copy uses another API version", async () => {
    stripeAnswers(customerEvent("stripe-copy@example.com", { api_version: "2024-06-20" }));
    const res = await deliver(customerEvent("posted@example.com"));

    expect(res.status).toBe(503);
    expectNothingWritten();
  });

  it("does not contact Stripe when the signature check fails", async () => {
    stripeAnswers(customerEvent("owner@example.com"));
    const res = await deliver(customerEvent("owner@example.com"), "whsec_some_other_secret");

    expect(res.status).toBe(400);
    expect(net.fetch).not.toHaveBeenCalled();
    expectNothingWritten();
  });
});
