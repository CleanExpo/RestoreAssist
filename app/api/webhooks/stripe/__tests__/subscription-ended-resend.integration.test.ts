/**
 * RA-8705 — a "plan ended" email proven unsent goes out once from the retry
 * job, against a real database: the row is written with the downgrade, and two
 * jobs running at the same moment send one email. Stripe and the email call
 * are stand-ins. Runs when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const { send, retrieve } = vi.hoisted(() => ({
  send: vi.fn(),
  retrieve: vi.fn(),
}));
vi.mock("@/lib/email", async (original) => ({
  ...(await original<typeof import("@/lib/email")>()),
  sendSubscriptionCancelledEmail: send,
}));
vi.mock("@/lib/stripe", async (original) => ({
  ...(await original<typeof import("@/lib/stripe")>()),
  stripe: { subscriptions: { retrieve }, customers: { retrieve: vi.fn() } },
}));

import type Stripe from "stripe";
import { handleSubscriptionDeleted } from "@/app/api/webhooks/stripe/route";
import {
  queueEndedNotice,
  resendUnsentEndedNotices,
} from "@/lib/billing/subscription-notice";
import { EmailDeliveryRejected } from "@/lib/email-delivery-errors";
import { prisma } from "@/lib/prisma";

const HAS_DB = !!process.env.DATABASE_URL;
const S = `ra8705-${Date.now().toString(36)}`;
const HOUR = 3_600_000;

describe.skipIf(!HAS_DB)("the plan-ended email re-send (RA-8705)", () => {
  const userIds: string[] = [];
  const subIds: string[] = [];

  async function holder(name: string, status: "ACTIVE" | "CANCELED") {
    const subscriptionId = `sub_${S}_${name}`;
    const email = `${S}-${name}@test.local`;
    const user = await prisma.user.create({
      data: {
        email,
        subscriptionId,
        subscriptionStatus: status,
        subscriptionEndsAt: status === "CANCELED" ? new Date() : null,
        stripeCustomerId: `cus_${S}_${name}`,
      },
      select: { id: true },
    });
    userIds.push(user.id);
    subIds.push(subscriptionId);
    const subscription = {
      id: subscriptionId,
      customer: `cus_${S}_${name}`,
      status: "canceled",
      metadata: { userId: user.id },
    } as unknown as Stripe.Subscription;
    return { userId: user.id, email, subscription };
  }

  const key = (subscription: Stripe.Subscription) =>
    `subscription-ended:${subscription.id}`;
  const row = (subscription: Stripe.Subscription) =>
    prisma.outboundEmailDelivery.findUnique({
      where: { idempotencyKey: key(subscription) },
      select: { status: true, attemptCount: true, resolvedAt: true },
    });
  const age = (subscription: Stripe.Subscription) =>
    prisma.outboundEmailDelivery.update({
      where: { idempotencyKey: key(subscription) },
      data: { updatedAt: new Date(Date.now() - 2 * HOUR) },
      select: { id: true },
    });
  const sendsTo = (email: string) =>
    send.mock.calls.filter(([mail]) => mail.recipientEmail === email).length;

  beforeAll(() => {
    send.mockResolvedValue({ data: { id: `msg_${S}` } });
  });

  afterAll(async () => {
    await prisma.outboundEmailDelivery.deleteMany({
      where: { idempotencyKey: { in: subIds.map((id) => `subscription-ended:${id}`) } },
    });
    await prisma.notification.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.subscriptionEvent.deleteMany({
      where: { userId: { in: userIds } },
    });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });

  it("a refused email is sent again once, even by two jobs at the same moment", async () => {
    const { email, subscription, userId } = await holder("refused", "ACTIVE");
    send.mockRejectedValueOnce(new EmailDeliveryRejected("refused"));
    retrieve.mockResolvedValue(subscription);

    await handleSubscriptionDeleted({
      id: `evt_${S}`,
      type: "customer.subscription.deleted",
      data: { object: subscription },
    } as unknown as Stripe.Event);

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { subscriptionStatus: true },
    });
    expect(user?.subscriptionStatus).toBe("CANCELED");
    expect(await row(subscription)).toMatchObject({
      status: "FAILED",
      attemptCount: 1,
      resolvedAt: null,
    });

    await age(subscription);
    await Promise.all([resendUnsentEndedNotices(), resendUnsentEndedNotices()]);

    expect(sendsTo(email)).toBe(2);
    expect(await row(subscription)).toMatchObject({
      status: "SENT",
      attemptCount: 2,
    });
  });

  it("an owed email behind more than a page of older rows that are not due is sent", async () => {
    const { email, subscription, userId } = await holder("paged", "CANCELED");
    retrieve.mockResolvedValue(subscription);
    // Keys that sort before the holder's, touched longer ago, and not yet due.
    const crowd = Array.from({ length: 201 }, (_, i) => `sub_${S}_0crowd${i}`);
    subIds.push(...crowd);
    await prisma.outboundEmailDelivery.createMany({
      data: crowd.map((id) => ({
        idempotencyKey: `subscription-ended:${id}`,
        kind: "SUBSCRIPTION_ENDED",
        recipient: `${id}@test.local`,
        status: "FAILED",
        payloadHash: id,
        attemptCount: 10,
        lastError: "refused",
        updatedAt: new Date(Date.now() - 3 * HOUR),
      })),
    });
    await prisma.$transaction((tx) => queueEndedNotice(subscription, userId, tx));
    await age(subscription);

    await resendUnsentEndedNotices();

    expect(sendsTo(email)).toBe(1);
    expect(await row(subscription)).toMatchObject({ status: "SENT" });
  });

  it("an email owed but never started is sent, and queueing it again changes nothing", async () => {
    const { email, subscription, userId } = await holder("unstarted", "CANCELED");
    retrieve.mockResolvedValue(subscription);
    const queue = () =>
      prisma.$transaction((tx) => queueEndedNotice(subscription, userId, tx));
    await queue();
    expect(await row(subscription)).toMatchObject({
      status: "FAILED",
      attemptCount: 0,
    });

    await resendUnsentEndedNotices();
    expect(sendsTo(email)).toBe(0);

    await age(subscription);
    await resendUnsentEndedNotices();
    expect(sendsTo(email)).toBe(1);
    await queue();
    expect(await row(subscription)).toMatchObject({
      status: "SENT",
      attemptCount: 1,
    });
  });
});
