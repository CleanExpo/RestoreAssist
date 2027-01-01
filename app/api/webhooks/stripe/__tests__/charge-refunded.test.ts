/**
 * RA-6965 / RA-6939 — scoped refund revocation.
 *
 * The pinned 2026-05-27 API removed `Charge.invoice` / `Charge.subscription`,
 * so the handler resolves the subscription via Stripe's documented path:
 *   charge.payment_intent
 *     -> invoicePayments.list({ payment: { payment_intent } })
 *     -> InvoicePayment.invoice
 *     -> invoice.parent.subscription_details.subscription
 *
 * `charge.refunded` must revoke access ONLY when the refunded charge resolves to
 * a SUBSCRIPTION INVOICE. A refunded one-time addon/lifetime charge (no invoice
 * payment) — or a one-off invoice with no subscription linkage — on a customer
 * who also holds an active subscription must NOT cancel that subscription.
 *
 * RA-6976: revocation must also be scoped to the user's CURRENT subscription.
 * A refund on a stale invoice from a subscription the user has since replaced
 * (cancelled then re-subscribed) must NOT revoke the new, current subscription.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

vi.mock("@/lib/prisma", () => {
  const prisma: Record<string, unknown> = {
    stripeWebhookEvent: {
      create: vi.fn().mockResolvedValue({}),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    subscriptionEvent: {
      findUnique: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
      create: vi.fn().mockResolvedValue({ id: "history_1" }),
    },
    user: {
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      update: vi.fn().mockResolvedValue({}),
      findFirst: vi.fn().mockResolvedValue({ id: "user_1" }),
    },
  };
  // RA-8708: the downgrade and the owed notice commit together.
  prisma.$transaction = vi.fn(async (work: (tx: unknown) => unknown) =>
    work(prisma),
  );
  return { prisma };
});
// RA-8708: who is told, and what, is tested in end-base-plan.test.ts.
vi.mock("@/lib/billing/subscription-notice", () => ({
  tellHolderPaymentFailed: vi.fn(async () => {}),
  tellHolderSubscriptionEnded: vi.fn(async () => {}),
  queueEndedNotice: vi.fn(async () => {}),
  reportEndedNoticeWithheld: vi.fn(),
}));
vi.mock("@/lib/stripe", async () => {
  const { eventsAsDelivered } = await import(
    "@/lib/billing/__tests__/stripe-events-double"
  );
  const constructEvent = vi.fn();
  return {
    stripe: {
      webhooks: { constructEvent },
      invoices: { retrieve: vi.fn() },
      invoicePayments: { list: vi.fn() },
      // RA-8709 / RA-8713: a subscription refund reads the subscription and,
      // when it ends the plan, ends it in Stripe (end-base-plan.test.ts).
      subscriptions: {
        retrieve: vi.fn(async (id: string) => ({
          id,
          status: "active",
          metadata: {},
          items: { data: [] },
        })),
        cancel: vi.fn(async (id: string) => ({ id, status: "canceled" })),
      },
      events: eventsAsDelivered(constructEvent),
    },
  };
});
vi.mock("next/headers", () => ({
  headers: vi.fn().mockResolvedValue(new Map([["stripe-signature", "sig"]])),
}));
process.env.STRIPE_WEBHOOK_SECRET = "whsec_test_secret";

import { POST } from "../route";
import { prisma } from "@/lib/prisma";
import { stripe } from "@/lib/stripe";

// downgradeUserToCanceled writes via prisma.user.update; a one-off refund must
// leave the user untouched (neither update nor updateMany called for revocation).
const userUpdate = (
  prisma as unknown as { user: { update: ReturnType<typeof vi.fn> } }
).user.update;
const invoicesRetrieve = (
  stripe as unknown as { invoices: { retrieve: ReturnType<typeof vi.fn> } }
).invoices.retrieve;
const invoicePaymentsList = (
  stripe as unknown as {
    invoicePayments: { list: ReturnType<typeof vi.fn> };
  }
).invoicePayments.list;

function makeChargeEvent(charge: Record<string, unknown>) {
  return {
    id: `evt_${Math.random().toString(36).slice(2)}`,
    type: "charge.refunded",
    data: {
      object: {
        refunded: true,
        customer: "cus_x",
        payment_intent: "pi_x",
        ...charge,
      },
    },
  };
}

function makeRequest() {
  return new NextRequest("http://localhost/api/webhooks/stripe", {
    method: "POST",
    body: "{}",
    headers: { "stripe-signature": "sig" },
  });
}

describe("charge.refunded — scoped revocation (RA-6965/RA-6939)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    (
      prisma as unknown as {
        stripeWebhookEvent: { create: ReturnType<typeof vi.fn> };
      }
    ).stripeWebhookEvent.create.mockResolvedValue({});
    (
      prisma as unknown as { user: { findFirst: ReturnType<typeof vi.fn> } }
    ).user.findFirst.mockResolvedValue({ id: "user_1", subscriptionId: "sub_1", subscriptionStatus: "ACTIVE" });
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  it("does NOT cancel the subscription for a refunded one-time addon charge (no invoice payment)", async () => {
    // A bare addon PaymentIntent has no InvoicePayment.
    vi.mocked(stripe.webhooks.constructEvent).mockReturnValue(
      makeChargeEvent({ payment_intent: "pi_addon" }) as never,
    );
    invoicePaymentsList.mockResolvedValue({ data: [] });

    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    expect(invoicePaymentsList).toHaveBeenCalledWith({
      payment: { type: "payment_intent", payment_intent: "pi_addon" },
      limit: 1,
    });
    // No invoice payment → no invoice retrieve, subscription left untouched.
    expect(invoicesRetrieve).not.toHaveBeenCalled();
    expect(userUpdate).not.toHaveBeenCalled();
  });

  it("does NOT cancel the subscription when the charge has no payment_intent", async () => {
    vi.mocked(stripe.webhooks.constructEvent).mockReturnValue(
      makeChargeEvent({ payment_intent: null }) as never,
    );

    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    expect(invoicePaymentsList).not.toHaveBeenCalled();
    expect(userUpdate).not.toHaveBeenCalled();
  });

  it("does NOT cancel the subscription for a refunded one-off invoiced charge (invoice has no subscription)", async () => {
    // Invoiced, but the invoice is not subscription-linked.
    vi.mocked(stripe.webhooks.constructEvent).mockReturnValue(
      makeChargeEvent({ payment_intent: "pi_oneoff" }) as never,
    );
    invoicePaymentsList.mockResolvedValue({
      data: [{ invoice: "in_oneoff" }],
    });
    invoicesRetrieve.mockResolvedValue({
      id: "in_oneoff",
      parent: { subscription_details: null },
    });

    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    expect(invoicesRetrieve).toHaveBeenCalledWith("in_oneoff");
    expect(userUpdate).not.toHaveBeenCalled();
  });

  it("cancels the subscription for a refunded subscription-invoice charge", async () => {
    vi.mocked(stripe.webhooks.constructEvent).mockReturnValue(
      makeChargeEvent({ payment_intent: "pi_sub" }) as never,
    );
    invoicePaymentsList.mockResolvedValue({
      data: [{ invoice: "in_123" }],
    });
    // 2026-05-27 linkage: invoice.parent.subscription_details.subscription.
    invoicesRetrieve.mockResolvedValue({
      id: "in_123",
      parent: { subscription_details: { subscription: "sub_1" } },
    });

    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    expect(invoicesRetrieve).toHaveBeenCalledWith("in_123");
    // downgradeUserToCanceled → prisma.user.update on the resolved user.
    // RA-8707: the write is conditional on the subscription the user holds.
    expect(userUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "user_1", AND: [{ subscriptionId: "sub_1" }, expect.objectContaining({ subscriptionId: "sub_1", subscriptionStatus: "ACTIVE" })] },
        data: expect.objectContaining({ subscriptionStatus: "CANCELED" }),
      }),
    );
  });

  it("RA-6976: does NOT cancel the CURRENT subscription when the refund belongs to a superseded (previous) subscription", async () => {
    // The user cancelled sub_old and re-subscribed as sub_new. A late refund
    // arrives on an invoice that still resolves to sub_old.
    (
      prisma as unknown as { user: { findFirst: ReturnType<typeof vi.fn> } }
    ).user.findFirst.mockResolvedValue({
      id: "user_1",
      subscriptionStatus: "ACTIVE",
      subscriptionId: "sub_new",
    });

    vi.mocked(stripe.webhooks.constructEvent).mockReturnValue(
      makeChargeEvent({ payment_intent: "pi_sub_old" }) as never,
    );
    invoicePaymentsList.mockResolvedValue({
      data: [{ invoice: "in_old" }],
    });
    invoicesRetrieve.mockResolvedValue({
      id: "in_old",
      parent: { subscription_details: { subscription: "sub_old" } },
    });

    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    // The current subscription (sub_new) must be left untouched.
    expect(userUpdate).not.toHaveBeenCalled();
  });

  it("RA-6976: still cancels when the refund's invoice matches the user's CURRENT subscription", async () => {
    (
      prisma as unknown as { user: { findFirst: ReturnType<typeof vi.fn> } }
    ).user.findFirst.mockResolvedValue({
      id: "user_1",
      subscriptionStatus: "ACTIVE",
      subscriptionId: "sub_current",
    });

    vi.mocked(stripe.webhooks.constructEvent).mockReturnValue(
      makeChargeEvent({ payment_intent: "pi_sub_current" }) as never,
    );
    invoicePaymentsList.mockResolvedValue({
      data: [{ invoice: "in_current" }],
    });
    invoicesRetrieve.mockResolvedValue({
      id: "in_current",
      parent: { subscription_details: { subscription: "sub_current" } },
    });

    const res = await POST(makeRequest());
    expect(res.status).toBe(200);
    expect(userUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "user_1", AND: [{ subscriptionId: "sub_current" }, expect.objectContaining({ subscriptionId: "sub_current", subscriptionStatus: "ACTIVE" })] },
        data: expect.objectContaining({ subscriptionStatus: "CANCELED" }),
      }),
    );
  });
});
