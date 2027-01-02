/**
 * Looks a plan up with Stripe and puts it on the account: for someone back from
 * paying before the webhook has run, and for a refresh. Every write is for the
 * account as it was read before Stripe was asked.
 */
import type Stripe from "stripe";
import { LIFETIME_PRICING_EMAIL } from "@/lib/lifetime-pricing";
import { prisma } from "@/lib/prisma";
import { stripe } from "@/lib/stripe";
import { mustBeAsRead } from "./account-as-read";
import {
  AccountChanged,
  PLAN_BEFORE,
  billingPeriod,
  planAsItWas,
  untilAccountHolds,
} from "./billing-period";
import { customerByEmail } from "./customer-by-email";
import { planSubscriptionOf } from "./customer-subscriptions";
import { isLiveBaseSubscription, ownerAllows, planNameOf } from "./live-base-subscription";
import { allowanceFor } from "./monthly-reset";
import { recordChange } from "./subscription-history";
import { subscriptionStatusFromStripe } from "./stripe-status";

export const LIFETIME_CREDITS = 999999;

/** Lifetime access is bought once. Such an account has no subscription to follow. */
export const hasLifetime = (user: {
  lifetimeAccess?: boolean | null;
  subscriptionStatus?: unknown;
  subscriptionPlan?: string | null;
}) =>
  Boolean(user.lifetimeAccess) ||
  (user.subscriptionStatus === "ACTIVE" && user.subscriptionPlan === "Lifetime");

const readAccount = (id: string) =>
  prisma.user.findUnique({
    where: { id },
    select: {
      id: true,
      email: true,
      stripeCustomerId: true,
      lifetimeAccess: true,
      subscriptionPlan: true,
      creditsRemaining: true,
      ...PLAN_BEFORE,
    },
  });

/** Paid for lifetime access, where neither the webhook nor verify has run yet. */
async function paidForLifetime(
  user: { id: string; email: string | null },
  customer: string,
): Promise<boolean> {
  if (user.email !== LIFETIME_PRICING_EMAIL) return false;
  const sessions = await stripe.checkout.sessions.list({ customer, limit: 10 });
  return sessions.data.some(
    (s) =>
      s.mode === "payment" &&
      s.metadata?.type === "lifetime" &&
      s.payment_status === "paid" &&
      ownerAllows(s, user.id),
  );
}

export type FoundPlan =
  | { found: "plan"; name: string; creditsRemaining: number | null }
  | { found: "lifetime" }
  | { found: "no-account" }
  | { found: "no-customer" }
  | { found: "no-plan"; subscriptions: number };

/** Throws AccountChanged when the account never holds still. */
export function findPlan(userId: string): Promise<FoundPlan> {
  return untilAccountHolds<FoundPlan>(async () => {
    const user = await readAccount(userId);
    if (!user) return { found: "no-account" };
    if (hasLifetime(user)) return { found: "lifetime" };

    const save = (
      data: Parameters<typeof prisma.user.updateMany>[0]["data"],
      begun?: Stripe.Subscription,
    ) =>
      prisma.$transaction(async (tx) => {
        const { count } = await tx.user.updateMany({
          where: { id: userId, ...planAsItWas(user) },
          data,
        });
        if (count === 0) throw new AccountChanged(userId);
        if (!begun || user.subscriptionStatus === "ACTIVE") return;
        await recordChange(tx, {
          userId,
          from: user.subscriptionStatus,
          to: "ACTIVE",
          subscription: begun,
          sameSubscription: user.subscriptionId === begun.id,
        });
      });

    const customerId = user.stripeCustomerId ?? (await customerByEmail(user)).id;
    if (!customerId) {
      // A checkout can have saved one while Stripe was answering.
      await mustBeAsRead(userId, user);
      return { found: "no-customer" };
    }

    // Live = active, or a trialing BASE plan (Founding Trial early upgrade).
    const { plan, found } = await planSubscriptionOf(user, customerId, isLiveBaseSubscription);
    if (plan) {
      const name = planNameOf(plan);
      await save(
        {
          // RA-8431: the owner's reading; a live plan reads as ACTIVE.
          subscriptionStatus: subscriptionStatusFromStripe(plan) ?? undefined,
          subscriptionPlan: name,
          stripeCustomerId: customerId,
          subscriptionId: plan.id,
          ...billingPeriod(plan, user.subscriptionId),
          ...allowanceFor(plan.id, user.subscriptionId),
        },
        plan,
      );
      return { found: "plan", name, creditsRemaining: user.creditsRemaining };
    }

    if (await paidForLifetime(user, customerId)) {
      await save({
        lifetimeAccess: true,
        subscriptionStatus: "ACTIVE",
        subscriptionPlan: "Lifetime",
        creditsRemaining: LIFETIME_CREDITS,
      });
      return { found: "lifetime" };
    }

    if (!user.stripeCustomerId) await save({ stripeCustomerId: customerId });
    else await mustBeAsRead(userId, user);
    return { found: "no-plan", subscriptions: found };
  });
}
