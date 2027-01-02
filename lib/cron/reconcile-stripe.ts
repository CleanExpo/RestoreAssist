import { prisma } from "@/lib/prisma";
import { stripe } from "@/lib/stripe";
import { endBasePlan } from "@/app/api/webhooks/stripe/route";
import { hasLifetime } from "@/lib/billing/lifetime";
import { subscriptionStatusFromStripe } from "@/lib/billing/stripe-status";
import {
  TECHNICIAN_SEATS_ADDON_SUBSCRIPTION_TYPE,
  TECHNICIAN_SEATS_SKU,
} from "@/lib/billing/technician-seats-addon";
import type { CronJobResult } from "./runner";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Compares what Stripe bills for technician seats with what the app counts. A
 * customer who paid and has no usable seat otherwise only surfaces when they
 * complain. Reports only: healing stays with the webhook and the in-app sync.
 */
async function reconcileSeats(): Promise<{
  seatMismatches: number;
  paidSeatsWithNoRow: number;
  seatsErrored: number;
}> {
  const rows = await prisma.featureEntitlement.findMany({
    where: {
      sku: TECHNICIAN_SEATS_SKU,
      active: true,
      stripeSubscriptionId: { not: null },
    },
    select: { id: true, seats: true, stripeSubscriptionId: true },
    take: 1000,
  });

  let seatMismatches = 0;
  let seatsErrored = 0;
  const known = new Set<string>();
  for (const row of rows) {
    const subscriptionId = row.stripeSubscriptionId;
    if (!subscriptionId) continue;
    known.add(subscriptionId);
    try {
      const sub = await stripe.subscriptions.retrieve(subscriptionId);
      if ((sub.items.data[0]?.quantity ?? 0) !== (row.seats ?? 0)) {
        seatMismatches++;
        console.error(
          `[cron/reconcile-stripe] seat count differs on entitlement ${row.id}, subscription ${subscriptionId}`,
        );
      }
    } catch (err: unknown) {
      seatsErrored++;
      console.error(
        `[cron/reconcile-stripe] Failed to read seat subscription ${subscriptionId}:`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  const customers = await prisma.user.findMany({
    where: {
      // Seats can be bought during a trial, before the plan.
      subscriptionStatus: { in: ["ACTIVE", "TRIAL"] },
      stripeCustomerId: { not: null },
    },
    select: { id: true, stripeCustomerId: true },
    take: 1000,
  });
  let paidSeatsWithNoRow = 0;
  for (const customer of customers) {
    if (!customer.stripeCustomerId) continue;
    try {
      const listed = await stripe.subscriptions.list({
        customer: customer.stripeCustomerId,
        status: "active",
        limit: 100,
      });
      for (const sub of listed.data) {
        if (
          sub.metadata?.type === TECHNICIAN_SEATS_ADDON_SUBSCRIPTION_TYPE &&
          !known.has(sub.id)
        ) {
          paidSeatsWithNoRow++;
          console.error(
            `[cron/reconcile-stripe] paid seat subscription ${sub.id} has no entitlement row, user ${customer.id}`,
          );
        }
      }
    } catch (err: unknown) {
      seatsErrored++;
      console.error(
        `[cron/reconcile-stripe] Failed to list subscriptions for user ${customer.id}:`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  return { seatMismatches, paidSeatsWithNoRow, seatsErrored };
}

/**
 * Stripe reconciliation safety net — RA-6939.
 *
 * The `customer.subscription.deleted` webhook can miss its user (or never
 * arrive). This cron closes that gap: for every locally-active subscription it
 * asks Stripe for the real status and, when Stripe reports the subscription
 * canceled or deleted, ends the plan through the same owner
 * `handleSubscriptionDeleted` uses (endBasePlan), so the user loses premium
 * access and is told once (RA-8708).
 *
 * It also fails the run on a seat mismatch, because a failed run is what the
 * cron watchdog can see.
 *
 * Runs: /api/cron/reconcile-stripe.
 */
export async function reconcileStripe(): Promise<CronJobResult> {
  const active = await prisma.user.findMany({
    where: {
      subscriptionStatus: "ACTIVE",
      subscriptionId: { not: null },
    },
    select: {
      id: true,
      subscriptionId: true,
      subscriptionStatus: true,
      subscriptionPlan: true,
      lifetimeAccess: true,
    },
    take: 1000,
  });

  let downgraded = 0;
  let errored = 0;

  for (const user of active) {
    // Lifetime access stands whatever became of a plan held before it.
    if (!user.subscriptionId || hasLifetime(user)) continue;

    try {
      const sub = await stripe.subscriptions.retrieve(user.subscriptionId);
      // RA-8431: the one owner decides; this cron still acts only on CANCELED.
      if (subscriptionStatusFromStripe(sub) === "CANCELED") {
        // RA-8707: name the subscription Stripe was asked about, so a user
        // who moved to a new one in the meantime is left alone.
        // RA-8708: the one owner also tells the holder, once.
        const outcome = await endBasePlan({
          userId: user.id,
          subscription: sub,
          cause: "reconciled",
        });
        if (outcome?.applied) downgraded++;
      }
    } catch (err: unknown) {
      // A deleted subscription returns resource_missing — Stripe no longer
      // knows it, so treat it as canceled and downgrade. Any other error is
      // logged and skipped (retried next run).
      if (
        typeof err === "object" &&
        err !== null &&
        "code" in err &&
        (err as { code?: string }).code === "resource_missing"
      ) {
        // No Stripe object exists any more; the owner needs only the id.
        const outcome = await endBasePlan({
          userId: user.id,
          subscription: { id: user.subscriptionId },
          cause: "reconciled",
        });
        if (outcome?.applied) downgraded++;
      } else {
        errored++;
        console.error(
          `[cron/reconcile-stripe] Failed to reconcile user ${user.id}:`,
          err instanceof Error ? err.message : err,
        );
      }
    }
  }

  const seats = await reconcileSeats();
  // Owners who finished terms a day ago and still have no business are stalled
  // on the setup path. Counted for the run record; a non-zero count is not a
  // billing fault, so it does not fail the run.
  const ownersWithNoOrganisation = await prisma.user.count({
    where: {
      role: "ADMIN",
      organizationId: null,
      pendingInviteIdentity: false,
      needsOnboarding: false,
      createdAt: { lt: new Date(Date.now() - DAY_MS) },
    },
  });

  const unmatched = seats.seatMismatches + seats.paidSeatsWithNoRow;
  if (unmatched > 0) {
    throw new Error(
      `Technician seat mismatch: ${seats.seatMismatches} differ from Stripe, ${seats.paidSeatsWithNoRow} paid with no row`,
    );
  }

  return {
    itemsProcessed: downgraded,
    metadata: {
      candidates: active.length,
      downgraded,
      errored,
      ...seats,
      ownersWithNoOrganisation,
    },
  };
}
