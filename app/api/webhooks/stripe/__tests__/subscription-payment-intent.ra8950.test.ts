/**
 * RA-8950: a new subscriber's own subscription payment must not be refused.
 *
 * Found on the live paid walk (07/12/2026): Stripe sent payment_intent.succeeded
 * for the PaymentIntent of a subscription's first invoice. That PaymentIntent
 * carries no RestoreAssist metadata at all (Stripe creates it for the
 * subscription invoice), so the handler answered 400 "Missing invoiceId
 * metadata". Stripe then retried, and every retry called
 * stripeWebhookEvent.create() again, which Prisma logged as a unique-constraint
 * error even though the code caught it.
 *
 * These tests use Stripe-shaped fixture objects only (no keys, no network):
 *  1. subscription PaymentIntent (no RestoreAssist metadata) -> 200, row SKIPPED
 *  2. a RestoreAssist invoice PaymentIntent (type=invoice) that lost its
 *     invoiceId -> still 400, row FAILED so a redelivery reprocesses it
 *  3. a redelivered event whose row exists -> 200 without calling create()
 *  4. a redelivery over a FAILED row still reprocesses (RA-6962), without create()
 *  5. the P2002 race fallback is kept: pre-read finds nothing, create() loses
 *     the race, the existing row's status decides
 *  6. a failing pre-read does not block the first delivery
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const tx = vi.hoisted(() => ({
  invoice: { findUnique: vi.fn(), updateMany: vi.fn() },
  invoicePayment: { findUnique: vi.fn(), create: vi.fn() },
  invoicePaymentAllocation: { findUnique: vi.fn(), create: vi.fn() },
  invoiceAuditLog: { create: vi.fn() },
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    stripeWebhookEvent: {
      create: vi.fn(),
      findUnique: vi.fn(),
      updateMany: vi.fn(),
    },
    $transaction: vi.fn(
      async (fn: (transaction: typeof tx) => Promise<unknown>) => fn(tx),
    ),
  },
}));

vi.mock("@/lib/stripe", async () => {
  const { eventsAsDelivered } = await import(
    "@/lib/billing/__tests__/stripe-events-double"
  );
  const constructEvent = vi.fn();
  return {
    stripe: {
      webhooks: { constructEvent },
      events: eventsAsDelivered(constructEvent),
    },
  };
});

vi.mock("next/headers", () => ({
  headers: vi
    .fn()
    .mockResolvedValue(new Map([["stripe-signature", "test-sig"]])),
}));
vi.mock("@/lib/lifecycle/subscribers/invoice-paid", () => ({
  onInvoicePaid: vi.fn().mockResolvedValue({ ok: true, notified: true }),
}));

process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_secret";

import { POST } from "../route";
import { prisma } from "@/lib/prisma";
import { stripe } from "@/lib/stripe";

const swe = (
  prisma as unknown as {
    stripeWebhookEvent: {
      create: ReturnType<typeof vi.fn>;
      findUnique: ReturnType<typeof vi.fn>;
      updateMany: ReturnType<typeof vi.fn>;
    };
  }
).stripeWebhookEvent;

const P2002 = Object.assign(
  new Error(
    "Unique constraint failed on the constraint: `StripeWebhookEvent_stripeEventId_key`",
  ),
  { code: "P2002" },
);

/**
 * The PaymentIntent Stripe creates for a subscription's first invoice
 * (Checkout in subscription mode). Stripe sets no metadata on it: the
 * subscription and checkout metadata stay on those objects.
 */
function subscriptionPaymentIntentEvent(id = "evt_sub_pi_1") {
  return {
    id,
    object: "event",
    type: "payment_intent.succeeded",
    livemode: false,
    data: {
      object: {
        id: "pi_sub_first_invoice",
        object: "payment_intent",
        amount: 9_900,
        amount_received: 9_900,
        currency: "aud",
        customer: "cus_new_subscriber",
        description: "Subscription creation",
        latest_charge: "ch_sub_first_invoice",
        created: 1_796_000_000,
        status: "succeeded",
        metadata: {},
      },
    },
  };
}

/** A RestoreAssist invoice PaymentIntent that lost only its invoiceId. */
function invoicePaymentIntentMissingIdEvent() {
  return {
    id: "evt_inv_pi_missing_id",
    object: "event",
    type: "payment_intent.succeeded",
    livemode: false,
    data: {
      object: {
        id: "pi_invoice_missing_id",
        object: "payment_intent",
        amount: 10_000,
        amount_received: 10_000,
        currency: "aud",
        latest_charge: "ch_invoice_missing_id",
        created: 1_796_000_000,
        status: "succeeded",
        metadata: { type: "invoice", invoiceNumber: "RA-2026-0001" },
      },
    },
  };
}

function deliver(event: unknown) {
  vi.mocked(stripe.webhooks.constructEvent).mockReturnValue(event as never);
  return POST(
    new NextRequest("http://localhost/api/webhooks/stripe", {
      method: "POST",
      body: "{}",
      headers: { "stripe-signature": "test-sig" },
    }),
  );
}

/** The status values written to the event row, in order. */
function statusWrites(): string[] {
  return swe.updateMany.mock.calls
    .map(([arg]) => arg?.data?.status)
    .filter((s): s is string => typeof s === "string");
}

describe("RA-8950 subscription payment_intent.succeeded and redelivery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    swe.create.mockReset().mockResolvedValue({});
    swe.findUnique.mockReset().mockResolvedValue(null);
    swe.updateMany.mockReset().mockResolvedValue({ count: 1 });
    vi.mocked(prisma.$transaction).mockImplementation(
      async (fn: (transaction: typeof tx) => Promise<unknown>) => fn(tx),
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  it("answers 200 to a subscription PaymentIntent with no RestoreAssist metadata and records the row SKIPPED with a reason", async () => {
    const res = await deliver(subscriptionPaymentIntentEvent());

    expect(res.status).toBe(200);
    expect((await res.json()).received).toBe(true);
    // No invoice reconciliation was attempted.
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(tx.invoice.updateMany).not.toHaveBeenCalled();
    // The row is closed SKIPPED with a plain reason, never left PENDING and
    // never overwritten to COMPLETED afterwards.
    expect(statusWrites()).toEqual(["SKIPPED"]);
    expect(swe.updateMany).toHaveBeenCalledWith({
      where: { stripeEventId: "evt_sub_pi_1" },
      data: {
        status: "SKIPPED",
        processedAt: expect.any(Date),
        errorMessage: expect.stringMatching(/not a RestoreAssist invoice payment/i),
      },
    });
  });

  it("keeps 400 for a RestoreAssist invoice PaymentIntent (type=invoice) that lost its invoiceId, and marks the row FAILED so a redelivery reprocesses", async () => {
    const res = await deliver(invoicePaymentIntentMissingIdEvent());
    const body = await res.json();

    expect(res.status).toBe(400);
    expect(body.error.message).toBe("Missing invoiceId metadata");
    expect(statusWrites()).toEqual(["FAILED"]);
    expect(swe.updateMany).toHaveBeenCalledWith({
      where: { stripeEventId: "evt_inv_pi_missing_id" },
      data: expect.objectContaining({
        status: "FAILED",
        errorMessage: "Missing invoiceId metadata",
      }),
    });
  });

  it.each([
    ["invoiceNumber", { invoiceNumber: "RA-2026-0001" }],
    ["workspaceId", { workspaceId: "ws_1" }],
    ["an unknown type", { type: "something_new" }],
  ])(
    "keeps 400 when a PaymentIntent carries a RestoreAssist marker (%s) but no invoiceId",
    async (_label, metadata) => {
      const event = subscriptionPaymentIntentEvent("evt_partial_markers");
      event.data.object.metadata = metadata as Record<string, never>;

      const res = await deliver(event);

      expect(res.status).toBe(400);
      expect(statusWrites()).toEqual(["FAILED"]);
    },
  );

  it("does not answer 200 when the SKIPPED row write fails: the failure path marks FAILED and answers 500 so the event is retried", async () => {
    swe.updateMany.mockRejectedValueOnce(new Error("db blip on SKIPPED"));

    const res = await deliver(subscriptionPaymentIntentEvent());

    expect(res.status).toBe(500);
    expect(statusWrites()).toEqual(["SKIPPED", "FAILED"]);
  });

  it("does not leave a fresh PENDING row when the FAILED write for a missing invoiceId fails: the failure path writes FAILED again", async () => {
    swe.updateMany.mockRejectedValueOnce(new Error("db blip on FAILED"));

    const res = await deliver(invoicePaymentIntentMissingIdEvent());

    expect(res.status).toBe(500);
    expect(statusWrites()).toEqual(["FAILED", "FAILED"]);
  });

  it("acknowledges a redelivered event whose row is already recorded without calling create (no Prisma unique-constraint error)", async () => {
    swe.findUnique.mockResolvedValue({
      status: "SKIPPED",
      createdAt: new Date(),
    });
    // What the database would do if create() were called again.
    swe.create.mockRejectedValue(P2002);

    const res = await deliver(subscriptionPaymentIntentEvent());

    expect(res.status).toBe(200);
    expect(swe.create).not.toHaveBeenCalled();
    // Already handled: the row is not touched and nothing is reprocessed.
    expect(swe.updateMany).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("reprocesses a redelivery over a FAILED row (RA-6962) without calling create", async () => {
    swe.findUnique.mockResolvedValue({
      status: "FAILED",
      createdAt: new Date(),
    });
    swe.create.mockRejectedValue(P2002);

    const res = await deliver(subscriptionPaymentIntentEvent());

    expect(res.status).toBe(200);
    expect(swe.create).not.toHaveBeenCalled();
    // Reset to PENDING, then closed by this delivery.
    expect(statusWrites()).toEqual(["PENDING", "SKIPPED"]);
  });

  it("keeps the P2002 fallback for a race: pre-read finds nothing, create loses, the existing row decides", async () => {
    swe.findUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ status: "PENDING", createdAt: new Date() });
    swe.create.mockRejectedValueOnce(P2002);

    const res = await deliver(subscriptionPaymentIntentEvent());

    expect(res.status).toBe(200);
    expect(swe.create).toHaveBeenCalledTimes(1);
    // A fresh PENDING row means another delivery is in flight: acknowledge only.
    expect(swe.updateMany).not.toHaveBeenCalled();
  });

  it("still claims and processes the first delivery when the pre-read itself fails", async () => {
    swe.findUnique.mockRejectedValueOnce(new Error("db blip"));

    const res = await deliver(subscriptionPaymentIntentEvent());

    expect(res.status).toBe(200);
    expect(swe.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        stripeEventId: "evt_sub_pi_1",
        status: "PENDING",
      }),
    });
    expect(statusWrites()).toEqual(["SKIPPED"]);
  });
});
