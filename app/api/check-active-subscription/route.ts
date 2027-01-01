import { NextRequest, NextResponse } from "next/server";
import type Stripe from "stripe";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { stripe } from "@/lib/stripe";
import { prisma } from "@/lib/prisma";
import { LIFETIME_PRICING_EMAIL } from "@/lib/lifetime-pricing";
import { applyRateLimit } from "@/lib/rate-limiter";
import { apiError, fromException } from "@/lib/api-errors";
import {
  AccountChanged,
  PLAN_BEFORE,
  billingPeriod,
  planAsItWas,
  untilAccountHolds,
} from "@/lib/billing/billing-period";
import { planSubscriptionOf } from "@/lib/billing/customer-subscriptions";
import { isLiveBaseSubscription, ownerAllows, planNameOf } from "@/lib/billing/live-base-subscription";
import { firstOfNextMonth } from "@/lib/billing/monthly-reset";
import { recordChange } from "@/lib/billing/subscription-history";
import { subscriptionStatusFromStripe } from "@/lib/billing/stripe-status";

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
type Account = NonNullable<Awaited<ReturnType<typeof readAccount>>>;

const active = (plan: string | null, creditsRemaining: number | null) =>
  NextResponse.json({
    success: true,
    subscription: { status: "ACTIVE", plan, creditsRemaining },
  });

const LIFETIME_CREDITS = 999999;

/** Lifetime one-time payers have no Stripe subscription. */
const hasLifetime = (user: Account) =>
  user.lifetimeAccess || (user.subscriptionStatus === "ACTIVE" && user.subscriptionPlan === "Lifetime");

/** The Stripe customer with the account's email, unless it is another user's. */
async function customerByEmail(user: Account): Promise<string | null> {
  if (!user.email) return null;
  const { data } = await stripe.customers.list({ email: user.email, limit: 1 });
  const found = data[0];
  if (!found || !ownerAllows(found, user.id)) return null;
  const holder = await prisma.user.findUnique({
    where: { stripeCustomerId: found.id },
    select: { id: true },
  });
  return holder && holder.id !== user.id ? null : found.id;
}

/** Paid for lifetime access, where neither the webhook nor verify has run yet. */
async function paidForLifetime(user: Account, customer: string): Promise<boolean> {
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

export async function POST(request: NextRequest) {
  try {
    const session = await getServerSession(authOptions);

    if (!session?.user?.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }
    const userId = session.user.id;

    // Rate-limit per authenticated user (session.user.id — IP keys are
    // bypassable on serverless cold starts). This endpoint writes subscription
    // state, so it is not a free read; cap polling/replay abuse.
    const rateLimited = await applyRateLimit(request, {
      maxRequests: 30,
      prefix: "check-active-sub",
      key: userId,
    });
    if (rateLimited) return rateLimited;

    const notFound = (message: string) =>
      apiError(request, { code: "NOT_FOUND", message, status: 404 });

    try {
      return await untilAccountHolds(async () => {
        const user = await readAccount(userId);
        if (!user) return notFound("User not found");
        if (hasLifetime(user)) return active("Lifetime", LIFETIME_CREDITS);

        // Every write below is for the account as it was just read. When it has
        // changed since, what Stripe said may be old, and all of this runs again.
        // A plan that begins here goes on record in the same commit.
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

        const customerId = user.stripeCustomerId ?? (await customerByEmail(user));
        if (!customerId) return notFound("No Stripe customer found");

        // Live = active, or a trialing BASE plan (Founding Trial early upgrade).
        const { plan, found } = await planSubscriptionOf(user, customerId, isLiveBaseSubscription);
        if (plan) {
          const planName = planNameOf(plan);
          await save(
            {
              // RA-8431: the owner's reading; a live plan reads as ACTIVE.
              subscriptionStatus: subscriptionStatusFromStripe(plan) ?? undefined,
              subscriptionPlan: planName,
              stripeCustomerId: customerId,
              subscriptionId: plan.id,
              ...billingPeriod(plan, user.subscriptionId),
              // RA-6962 (review): the month's usage starts again ONLY on a
              // genuinely DIFFERENT subscription id, never on a status flip, so a
              // poll can't hand out the allowance twice. A renewal is
              // lib/report-limits.ts's. The signup bonus is the webhook's.
              ...(user.subscriptionId === plan.id
                ? {}
                : { monthlyReportsUsed: 0, monthlyResetDate: firstOfNextMonth(new Date()) }),
            },
            plan,
          );
          return active(planName, user.creditsRemaining);
        }

        if (await paidForLifetime(user, customerId)) {
          await save({
            lifetimeAccess: true,
            subscriptionStatus: "ACTIVE",
            subscriptionPlan: "Lifetime",
            creditsRemaining: LIFETIME_CREDITS,
          });
          return active("Lifetime", LIFETIME_CREDITS);
        }

        // Nothing found goes by the same rule: a plan begun while Stripe was
        // answering must not be reported as none.
        if (!user.stripeCustomerId) await save({ stripeCustomerId: customerId });
        else if ((await readAccount(userId))?.updatedAt?.getTime() !== user.updatedAt?.getTime()) {
          throw new AccountChanged(userId);
        }
        return NextResponse.json(
          { error: "No active subscription found", foundSubscriptions: found },
          { status: 404 },
        );
      });
    } catch (err) {
      if (err instanceof AccountChanged) {
        return apiError(request, {
          code: "CONFLICT",
          message: "Your subscription is being updated. Try again in a moment.",
          status: 409,
        });
      }
      // RA-786: do not leak stripeError.message to clients
      return fromException(request, err, { stage: "stripe-list-subscriptions" });
    }
  } catch (err) {
    return fromException(request, err, { stage: "load" });
  }
}
