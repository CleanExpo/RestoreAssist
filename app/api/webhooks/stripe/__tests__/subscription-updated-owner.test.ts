/**
 * customer.subscription.updated never restores access to a stored holder the
 * subscription does not belong to (review round 5, P1-R5-UPDATED-WEBHOOK-OWNER-BYPASS).
 *
 * The handler finds the user by subscriptionId. A subscription whose
 * metadata.userId names a different user must not flip that holder to ACTIVE;
 * a downgrade still applies, and a subscription naming nobody behaves as before.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/prisma", () => {
  const client: Record<string, unknown> = {
    subscriptionEvent: { findUnique: vi.fn(async (): Promise<unknown> => null), findMany: vi.fn(async () => []) },
    user: { findFirst: vi.fn(), update: vi.fn() },
  };
  client.$transaction = (work: (tx: unknown) => unknown) => work(client);
  return { prisma: client };
});
vi.mock("@/lib/stripe", () => ({
  stripe: { subscriptions: { retrieve: vi.fn() } },
}));
vi.mock("@/lib/billing/subscription-event", () => ({
  recordSubscriptionEvent: vi.fn(async () => ({ kind: "recorded" })),
}));

import { handleSubscriptionUpdated } from "../route";
import { prisma } from "@/lib/prisma";
import { stripe } from "@/lib/stripe";

/** Handles the event while Stripe holds the subscription as it shows it. */
function handle(event: ReturnType<typeof updated>) {
  vi.mocked(stripe.subscriptions.retrieve).mockResolvedValue(
    event.data.object as never,
  );
  return handleSubscriptionUpdated(event as never);
}

function updated(status: string, metadata: Record<string, string>) {
  return {
    id: "evt_1",
    type: "customer.subscription.updated",
    data: { object: { id: "sub_x", status, metadata, items: { data: [{ price: { id: "price_plan" } }] } } },
  };
}

const READ_AT = new Date("2026-12-01T00:00:00Z");

describe("handleSubscriptionUpdated — explicit owner", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(prisma.user.findFirst).mockResolvedValue({
      id: "u1",
      subscriptionStatus: "CANCELED",
    } as never);
  });

  it("does not activate a holder the subscription names another owner for", async () => {
    await handle(updated("active", { userId: "u2" }));
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it("still activates the named owner, and a subscription naming nobody", async () => {
    await handle(updated("active", { userId: "u1" }));
    await handle(updated("active", {}));
    expect(prisma.user.update).toHaveBeenCalledTimes(2);
  });

  it("carries the new period end when a trial converts (trialing -> active, both ACTIVE)", async () => {
    vi.mocked(prisma.user.findFirst).mockResolvedValue({
      id: "u1",
      subscriptionStatus: "ACTIVE",
      subscriptionId: "sub_x",
      subscriptionEndsAt: new Date(1_900_000_000 * 1000),
      updatedAt: READ_AT,
    } as never);
    const ev = updated("active", { userId: "u1" }) as any;
    ev.data.object.items = { data: [{ current_period_end: 2_000_000_000, price: { id: "price_plan" } }] };
    await handle(ev);
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: {
        id: "u1",
        AND: [
          { subscriptionId: "sub_x" },
          // Only while the account is the one read before Stripe was asked.
          {
            subscriptionId: "sub_x",
            subscriptionStatus: "ACTIVE",
            subscriptionEndsAt: new Date(1_900_000_000 * 1000),
            updatedAt: READ_AT,
          },
        ],
      },
      data: {
        subscriptionEndsAt: new Date(2_000_000_000 * 1000),
        nextBillingDate: new Date(2_000_000_000 * 1000),
        // An older answer that is still on its way is then not written over it.
        updatedAt: expect.any(Date),
      },
    });

    // The same end again: one guarded write, which starts no usage and gives no credits.
    vi.mocked(prisma.user.update).mockClear();
    vi.mocked(prisma.user.findFirst).mockResolvedValue({
      id: "u1",
      subscriptionStatus: "ACTIVE",
      subscriptionId: "sub_x",
      subscriptionEndsAt: new Date(2_000_000_000 * 1000),
      updatedAt: READ_AT,
    } as never);
    await handle(ev);
    expect(prisma.user.update).toHaveBeenCalledTimes(1);
    const [again] = vi.mocked(prisma.user.update).mock.calls[0];
    expect(again.where).toMatchObject({ AND: [{ subscriptionId: "sub_x" }, { updatedAt: READ_AT }] });
    expect(again.data).toMatchObject({ subscriptionEndsAt: new Date(2_000_000_000 * 1000) });
    for (const field of ["subscriptionStatus", "monthlyReportsUsed", "monthlyResetDate", "creditsRemaining"]) {
      expect(again.data).not.toHaveProperty(field);
    }

    // Another user's subscription writes nothing.
    vi.mocked(prisma.user.update).mockClear();
    const other = updated("active", { userId: "u2" }) as any;
    other.data.object.items = { data: [{ current_period_end: 2_000_000_000, price: { id: "price_plan" } }] };
    await handle(other);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it("still applies a downgrade to the stored holder", async () => {
    vi.mocked(prisma.user.findFirst).mockResolvedValue({
      id: "u1",
      subscriptionStatus: "ACTIVE",
    } as never);
    await handle(updated("past_due", { userId: "u2" }));
    expect(prisma.user.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ subscriptionStatus: "PAST_DUE" }) }),
    );
  });
});
