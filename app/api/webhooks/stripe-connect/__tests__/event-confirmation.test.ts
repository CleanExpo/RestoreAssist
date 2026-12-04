/**
 * RA-8860 — the Connect webhook acts only on the copy of an event retrieved
 * from Stripe, as the connected account, after the signature check.
 *
 * Uses the real Stripe SDK (real signature check, real request building and
 * real error classes) over a stubbed fetch, so no network is used.
 *
 * Mutation check: act on the posted body, drop the connected-account header,
 * write before retrieving, or treat a failed retrieval as success, and the
 * cases below fail.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const net = vi.hoisted(() => ({ fetch: vi.fn() }));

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

vi.mock("@/lib/prisma", () => ({
  prisma: {
    stripeWebhookEvent: {
      create: vi.fn(),
      findUnique: vi.fn(),
      updateMany: vi.fn(),
    },
    workspace: { updateMany: vi.fn() },
    $transaction: vi.fn(),
  },
}));
vi.mock("@/lib/lifecycle/subscribers/invoice-paid", () => ({
  onInvoicePaid: vi.fn().mockResolvedValue({ ok: true }),
}));

import Stripe from "stripe";
import { prisma } from "@/lib/prisma";
import { STRIPE_API_VERSION } from "@/lib/stripe";
import { POST } from "../route";

const SECRET = "whsec_connect_fixture";
const signer = new Stripe("sk_test_not_a_real_key", {
  apiVersion: STRIPE_API_VERSION,
});

type Json = Record<string, unknown>;

function accountEvent(chargesEnabled: boolean, over: Json = {}): Json {
  return {
    id: "evt_confirm_c1",
    object: "event",
    api_version: STRIPE_API_VERSION,
    livemode: false,
    account: "acct_A",
    type: "account.updated",
    data: {
      object: {
        id: "acct_A",
        object: "account",
        charges_enabled: chargesEnabled,
        details_submitted: true,
      },
    },
    ...over,
  };
}

function paymentEvent(): Json {
  return accountEvent(true, {
    id: "evt_confirm_c2",
    type: "payment_intent.succeeded",
    data: {
      object: {
        id: "pi_1",
        object: "payment_intent",
        status: "succeeded",
        amount_received: 11_000,
        currency: "aud",
        metadata: { type: "invoice", invoiceId: "inv_A", userId: "u_A" },
      },
    },
  });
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

function deliver(event: Json) {
  const body = JSON.stringify(event);
  return POST(
    new NextRequest("http://localhost/api/webhooks/stripe-connect", {
      method: "POST",
      body,
      headers: {
        "stripe-signature": signer.webhooks.generateTestHeaderString({
          payload: body,
          secret: SECRET,
        }),
      },
    }),
  );
}

function expectNothingWritten() {
  for (const fn of [
    prisma.stripeWebhookEvent.create,
    prisma.stripeWebhookEvent.updateMany,
    prisma.workspace.updateMany,
    prisma.$transaction,
  ]) {
    expect(fn).not.toHaveBeenCalled();
  }
}

beforeEach(() => {
  vi.clearAllMocks();
  net.fetch.mockReset();
  process.env.STRIPE_CONNECT_WEBHOOK_SECRET = SECRET;
  delete process.env.STRIPE_SECRET_KEY;
  vi.mocked(prisma.stripeWebhookEvent.create).mockResolvedValue({} as never);
  vi.mocked(prisma.stripeWebhookEvent.updateMany).mockResolvedValue({ count: 1 });
  vi.mocked(prisma.workspace.updateMany).mockResolvedValue({ count: 1 });
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  delete process.env.STRIPE_SECRET_KEY;
});

describe("Connect webhook — event confirmation (RA-8860)", () => {
  it("retrieves the event as the connected account before the first write", async () => {
    stripeAnswers(accountEvent(true));
    const res = await deliver(accountEvent(true));

    expect(res.status).toBe(200);
    expect(net.fetch).toHaveBeenCalledTimes(1);
    const [url, init] = net.fetch.mock.calls[0];
    expect(String(url)).toMatch(/\/v1\/events\/evt_confirm_c1$/);
    expect(new Headers(init.headers).get("stripe-account")).toBe("acct_A");
    expect(net.fetch.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(prisma.stripeWebhookEvent.create).mock.invocationCallOrder[0],
    );
  });

  it("acts on and records Stripe's copy, not the posted body", async () => {
    // The retrieved copy need not repeat `account`; the account it was
    // retrieved as is the one acted on.
    stripeAnswers(accountEvent(false, { account: undefined }));
    const res = await deliver(accountEvent(true));

    expect(res.status).toBe(200);
    expect(
      vi.mocked(prisma.workspace.updateMany).mock.calls[0][0].data,
    ).toMatchObject({ stripeConnectChargesEnabled: false });
    const recorded = vi.mocked(prisma.stripeWebhookEvent.create).mock.calls[0][0];
    expect(recorded.data.eventData).toContain('"charges_enabled":false');
  });

  it("refuses an event Stripe does not have, writing nothing", async () => {
    stripeAnswers(
      { error: { type: "invalid_request_error", code: "resource_missing", message: "No such event" } },
      404,
    );
    const res = await deliver(paymentEvent());

    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toBe("Event not found at Stripe");
    expectNothingWritten();
  });

  it.each([
    [401, { type: "invalid_request_error", message: "refused" }],
    [403, { type: "invalid_request_error", code: "account_invalid", message: "refused" }],
    [500, { type: "api_error", message: "unavailable" }],
  ])("answers a retryable 503 when Stripe answers %i, writing nothing", async (status, error) => {
    stripeAnswers({ error }, status);
    const res = await deliver(paymentEvent());

    expect(res.status).toBe(503);
    expectNothingWritten();
  });

  it("answers a retryable 503 when the retrieved copy names another account", async () => {
    stripeAnswers(accountEvent(true, { account: "acct_B" }));
    const res = await deliver(accountEvent(true));

    expect(res.status).toBe(503);
    expectNothingWritten();
  });

  it("answers a retryable 503 when Stripe's copy uses another API version", async () => {
    stripeAnswers(accountEvent(true, { api_version: "2024-06-20" }));
    const res = await deliver(accountEvent(true));

    expect(res.status).toBe(503);
    expectNothingWritten();
  });

  it("acknowledges an other-mode event without contacting Stripe or writing", async () => {
    process.env.STRIPE_SECRET_KEY = "sk_live_not_a_real_key";
    stripeAnswers(accountEvent(true));
    const res = await deliver(accountEvent(true, { livemode: false }));

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ warning: "livemode_mismatch" });
    expect(net.fetch).not.toHaveBeenCalled();
    expectNothingWritten();
  });
});
