/**
 * Shared recurring add-on (subscription-mode) fulfillment.
 *
 * Recurring packs (BOOKKEEPING, SERVICE_CRM, VOICE, …) create a SEPARATE Stripe
 * Subscription stamped with registry metadata. The FeatureEntitlement row is the
 * SSOT that `requireAddon()` and `/api/addons/catalog` both read.
 *
 * Primary path: Stripe webhook `customer.subscription.*` →
 * `applyRecurringAddonSubscription`.
 *
 * Self-heal / local-dev path: browser success page → `/api/addons/verify` and
 * webhook `checkout.session.completed` → `fulfillRecurringAddonFromSession`,
 * which retrieves the Subscription and applies the same upsert. Idempotent on
 * `(workspaceId, sku)`.
 *
 * Mirrors `lib/billing/fulfill-one-time.ts` for report packs / lifetime.
 */

import type Stripe from "stripe";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getRecurringAddon } from "@/lib/billing/addon-registry";
import { isOver } from "@/lib/billing/billing-period";
import { everySubscriptionOf, readSubscription, withProducts } from "@/lib/billing/customer-subscriptions";
import { addonOf } from "@/lib/billing/live-base-subscription";
import type { FulfillResult } from "@/lib/billing/fulfill-one-time";
import {
  COMPLIMENTARY_PRICE_ID,
  isComplimentaryEntitlement,
} from "@/lib/billing/founding-trial-grant";
import { maySubscriptionTakeAccount } from "@/lib/billing/subscription-takes-account";
import { TRIAL_SEAT_PRICE_ID } from "@/lib/billing/technician-seats";

export interface RecurringAddonFulfillResult extends FulfillResult {
  sku?: string;
  workspaceId?: string;
}

/** An add-on subscription that is paid for, so its pack is on. */
const isRunningAddon = (sub: Pick<Stripe.Subscription, "status">): boolean =>
  sub.status === "active" || sub.status === "trialing";

/** How often one event may find that its row changed before it gives up. */
const MAX_WRITE_ATTEMPTS = 3;

/** What a subscription writes to its entitlement row. */
const entitlementValues = (sub: Stripe.Subscription, perSeat?: boolean) => ({
  active: isRunningAddon(sub),
  // RA-6920 B6 — persist the purchased seat count for the quantity-based
  // TECHNICIAN_SEATS add-on only. Flat add-ons leave `seats` untouched (null).
  seats: perSeat ? (sub.items?.data?.[0]?.quantity ?? 1) : undefined,
  stripeSubscriptionId: sub.id,
  stripePriceId: sub.items?.data?.[0]?.price?.id ?? null,
});

/**
 * - `not-an-addon`: not one of our recurring add-on subscriptions.
 * - `written`: the row now says what this subscription says.
 * - `kept`: the row was left as it was.
 * - `changed`: the row is no longer the one the caller read before asking Stripe.
 */
type WriteOutcome = "not-an-addon" | "written" | "kept" | "changed";

/**
 * Upsert FeatureEntitlement from a Stripe Subscription's metadata.
 *
 * One row holds each add-on, but a business that cancels and buys again has two
 * subscriptions for it, and Stripe does not promise event order. RA-8029: an
 * event for a subscription the row does not hold never switches it off, and
 * takes the row only when maySubscriptionTakeAccount says so. When the one the
 * row holds ends, another that is still paid for takes over.
 *
 * @returns `true` when this is one of our recurring add-on subscriptions
 *   (handled — caller must NOT run base-plan handlers), `false` otherwise.
 */
export async function applyRecurringAddonSubscription(
  subscription: Stripe.Subscription,
): Promise<boolean> {
  // The event says which subscription to look at. What it says of it may be old.
  const named = await withProducts(subscription);
  if (!addonOf(named)) return false;
  await writeAsItIsNow(named);
  return true;
}

/** As Stripe has it now. One that Stripe no longer has is paid for by nobody. */
const readOrEnded = (named: Stripe.Subscription): Promise<Stripe.Subscription> =>
  readSubscription(named.id).catch((err: unknown) => {
    if ((err as { code?: string } | null)?.code !== "resource_missing") throw err;
    return { ...named, status: "canceled" as const };
  });

/**
 * RA-8029 — `ended` has just switched its row off. If the business still pays
 * for the same add-on through another subscription, that one takes the row. The
 * row is read before Stripe is, and the write needs it unchanged since, so an
 * event that lands in between is never overwritten from an old list.
 */
async function handOverToRunningAddon(
  ended: Stripe.Subscription,
): Promise<void> {
  const descriptor = addonOf(ended);
  const workspaceId = ended.metadata?.workspaceId;
  const customer =
    typeof ended.customer === "string" ? ended.customer : ended.customer?.id;
  if (!descriptor || !workspaceId || !customer) return;

  const row = await prisma.featureEntitlement.findUnique({
    where: { workspaceId_sku: { workspaceId, sku: descriptor.sku } },
    select: { active: true, updatedAt: true },
  });
  if (!row || row.active) return;

  // A list can lag behind: it can still have the one that ended, or another that
  // has ended since. So each is asked about before it takes the row.
  const listed = (await everySubscriptionOf(customer)).filter(
    (sub) => sub.id !== ended.id && isRunningAddon(sub),
  );
  const others = (await Promise.all(listed.map((sub) => withProducts(sub))))
    .filter(
      (sub) =>
        addonOf(sub)?.sku === descriptor.sku &&
        sub.metadata?.workspaceId === workspaceId,
    )
    .sort((a, b) => b.created - a.created);
  for (const listedSub of others) {
    const now = await readOrEnded(listedSub);
    if (!isRunningAddon(now)) continue;
    await prisma.featureEntitlement.updateMany({
      where: {
        workspaceId,
        sku: descriptor.sku,
        active: false,
        updatedAt: row.updatedAt,
      },
      data: entitlementValues(now, descriptor.perSeat),
    });
    return;
  }
}

/** The guarded write. Only writeAsItIsNow calls it. */
async function writeAddonEntitlement(
  subscription: Stripe.Subscription,
  /** The row as it was before Stripe was asked: the write needs it unchanged. */
  asRead: { row: { updatedAt: Date } | null },
): Promise<WriteOutcome> {
  const descriptor = addonOf(subscription);
  if (!descriptor) return "not-an-addon";

  const workspaceId = subscription.metadata?.workspaceId;
  if (!workspaceId) {
    // It IS one of our add-on events, but without a workspace we cannot grant
    // the entitlement. Log and claim it as ours so the caller does not
    // fall through to the base-plan handlers with an add-on subscription id.
    console.error(
      "[recurring-addon] subscription missing workspaceId metadata",
      subscription.id,
    );
    return "kept";
  }

  const active = isRunningAddon(subscription);
  const values = entitlementValues(subscription, descriptor.perSeat);

  // The row is this subscription's to write when nothing paid is on it. One that
  // is over has nothing left to collect, so it never takes the place of one that
  // still has: a second purchase is refused by what is on the row.
  const notHeldByAnother: Prisma.FeatureEntitlementWhereInput[] = [
    ...(isOver(subscription) ? [] : [{ active: false }]),
    { stripeSubscriptionId: null },
    { stripeSubscriptionId: subscription.id },
  ];
  const readRow = () =>
    prisma.featureEntitlement.findUnique({
      where: { workspaceId_sku: { workspaceId, sku: descriptor.sku } },
      select: {
        active: true,
        stripePriceId: true,
        stripeSubscriptionId: true,
        updatedAt: true,
      },
    });
  const unchanged: Prisma.FeatureEntitlementWhereInput[] = [
    asRead.row ? { updatedAt: asRead.row.updatedAt } : { id: { in: [] } },
  ];
  const hasChanged = (row: { updatedAt: Date } | null) =>
    row?.updatedAt?.getTime() !== asRead.row?.updatedAt?.getTime();
  const isUniqueConflict = (e: unknown) =>
    e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";
  const facts = {
    workspaceId,
    sku: descriptor.sku,
    subscriptionId: subscription.id,
    customerId:
      typeof subscription.customer === "string"
        ? subscription.customer
        : (subscription.customer?.id ?? null),
    status: subscription.status,
  };

  // D-029 / RA-8029 — only a paid seat replaces the free trial seat's marker. An
  // abandoned or declined checkout must not lift the day 15 lock by overwriting
  // it, and a late event from an older subscription must not end a newer paid
  // one, for seats and flat add-ons alike. Paid fulfilment can run at the same
  // moment, so the conditions sit in the write. No match means the row is one of
  // those, or does not exist: creating settles which. A unique conflict means a
  // row landed in between, so the conditional write runs once more: its own
  // subscription's row still takes the cancellation.
  if (!active) {
    const writeIfCurrent = () => prisma.featureEntitlement.updateMany({
      where: {
        workspaceId,
        sku: descriptor.sku,
        AND: [
          {
            OR: [
              { stripePriceId: null },
              {
                stripePriceId: {
                  notIn: [TRIAL_SEAT_PRICE_ID, COMPLIMENTARY_PRICE_ID],
                },
              },
            ],
          },
          { OR: notHeldByAnother },
          ...unchanged,
        ],
      },
      data: values,
    });
    if ((await writeIfCurrent()).count > 0) return "written";
    try {
      await prisma.featureEntitlement.create({
        data: { workspaceId, sku: descriptor.sku, ...values },
      });
    } catch (e) {
      if (!isUniqueConflict(e)) throw e;
      if ((await writeIfCurrent()).count > 0) return "written";
      const current = await readRow();
      if (hasChanged(current)) return "changed";
      console.warn(
        isComplimentaryEntitlement(current)
          ? "[recurring-addon] complimentary entitlement kept; subscription event not applied"
          : "[recurring-addon] entitlement is not held by this subscription; its ending was not applied",
        facts,
      );
      return "kept";
    }
    return "written";
  }

  // RA-7721 — a Founding Trial grant is free and stays free: never overwrite a
  // complimentary row (a checkout opened before the grant, or any later
  // subscription event). RA-8029 — nor a row a different running subscription
  // holds, unless Stripe says this one may replace it. Both filters sit in the
  // write. When they do not match an existing row, Prisma falls back to create
  // and hits the unique key; the row is then re-read to see which one it was.
  // Neither means two events for one subscription raced, and the write is tried
  // again, now as an update.
  //
  // Permission to replace covers the row exactly as it was read before Stripe
  // was asked: the held subscription can end and recover meanwhile, under the
  // same id.
  let replaceable: Prisma.FeatureEntitlementWhereInput | null = null;
  for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt += 1) {
    try {
      await prisma.featureEntitlement.upsert({
        where: {
          workspaceId_sku: { workspaceId, sku: descriptor.sku },
          OR: [
            { stripePriceId: null },
            { NOT: { stripePriceId: COMPLIMENTARY_PRICE_ID } },
          ],
          AND: [
            {
              OR: replaceable
                ? [...notHeldByAnother, replaceable]
                : notHeldByAnother,
            },
            ...unchanged,
          ],
        },
        create: { workspaceId, sku: descriptor.sku, ...values },
        update: values,
      });
      return "written";
    } catch (e) {
      if (!isUniqueConflict(e)) throw e;
    }

    const current = await readRow();
    if (hasChanged(current)) return "changed";
    if (isComplimentaryEntitlement(current)) {
      // A paid subscription exists for an add-on this business holds free
      // (a checkout that completed after the Founding Trial grant). The free
      // row is kept; whether to cancel and refund the subscription is an
      // owner decision (RULES.md #32), so it is surfaced, not actioned.
      console.error(
        "[recurring-addon] PAID SUBSCRIPTION ON A FREE FOUNDING TRIAL ADD-ON — needs owner review (cancel/refund)",
        facts,
      );
      return "kept";
    }

    replaceable = null;
    const held = current?.active ? current.stripeSubscriptionId : null;
    if (!current || !held || held === subscription.id) continue;
    const decision = await maySubscriptionTakeAccount(
      { subscriptionId: held, subscriptionStatus: null },
      subscription,
      true,
      readSubscription,
      isRunningAddon,
    );
    if (!decision.take) {
      console.warn(
        "[recurring-addon] a newer subscription holds this entitlement; event not applied",
        { ...facts, heldSubscriptionId: held },
      );
      return "kept";
    }
    replaceable = { stripeSubscriptionId: held, updatedAt: current.updatedAt };
  }
  throw new Error(
    `add-on entitlement ${descriptor.sku} kept changing while Stripe was being read; retry the delivery`,
  );
}

/**
 * Grant a recurring add-on entitlement from a completed Checkout Session
 * (`mode: subscription`, `metadata.type: addon_subscription`).
 *
 * Used by the webhook `checkout.session.completed` handler (so add-on checkouts
 * never fall through into base-plan activation) and by `/api/addons/verify`
 * (browser self-heal when webhooks are not reaching localhost).
 */
export async function fulfillRecurringAddonFromSession(
  session: Stripe.Checkout.Session,
): Promise<RecurringAddonFulfillResult> {
  if (session.metadata?.type !== "addon_subscription") {
    return { applied: false, reason: "not addon_subscription" };
  }

  const subscriptionId =
    typeof session.subscription === "string"
      ? session.subscription
      : session.subscription?.id;

  if (!subscriptionId) {
    return { applied: false, reason: "missing subscription on session" };
  }

  // Session metadata.type is "addon_subscription" (checkout marker) — NOT the
  // registry subscriptionType (e.g. "bookkeeping_addon"). Prefer the
  // Subscription's stamped type; if thin (local race), resolve via sku.
  const withSession = (subscription: Stripe.Subscription): Stripe.Subscription => {
    const sku =
      subscription.metadata?.sku ||
      addonOf(subscription)?.sku ||
      session.metadata?.sku ||
      "";
    return {
      ...subscription,
      metadata: {
        ...subscription.metadata,
        type:
          subscription.metadata?.type ||
          getRecurringAddon(sku)?.subscriptionType ||
          "",
        workspaceId:
          subscription.metadata?.workspaceId ||
          session.metadata?.workspaceId ||
          "",
        sku,
        userId:
          subscription.metadata?.userId || session.metadata?.userId || "",
      },
    };
  };
  const { outcome, running, now } = await writeAsItIsNow(
    withSession(await readSubscription(subscriptionId)),
    withSession,
  );
  const { sku, workspaceId } = now.metadata;
  if (outcome === "not-an-addon") {
    return { applied: false, reason: "unrecognized addon subscription type" };
  }

  // If workspace was missing, apply claimed the event but did not upsert.
  if (!workspaceId) {
    return {
      applied: false,
      reason: "missing workspaceId metadata",
      sku: sku || undefined,
    };
  }

  // A checkout that was paid once, and has been cancelled since, turns nothing on.
  if (!running) {
    return {
      applied: false,
      reason: "This add-on subscription isn't active",
      sku: sku || undefined,
      workspaceId,
    };
  }

  // Kept: the add-on is on, held by a newer subscription or the free grant.
  return {
    ...(outcome === "written"
      ? { applied: true }
      : { applied: false, deduped: true }),
    sku: sku || undefined,
    workspaceId,
  };
}

/**
 * Reconcile FeatureEntitlement rows from the customer's live Stripe
 * subscriptions. Heals local/dev (and missed-webhook) cases where Checkout
 * succeeded but `customer.subscription.*` never reached the app.
 *
 * Safe to call repeatedly — each apply is an idempotent upsert.
 *
 * @returns number of recurring add-on subscriptions examined, and how many
 *   add-ons are on because of them (two subscriptions can be for the same one)
 */
export async function syncRecurringAddonsFromStripe(
  stripeCustomerId: string,
): Promise<{ examined: number; granted: number }> {
  const all = await everySubscriptionOf(stripeCustomerId);
  const listed = (await Promise.all(all.map((sub) => withProducts(sub)))).filter(addonOf);

  // Those that are over go first, then those with something left to pay, then the
  // live ones, each from old to new. Each write guards itself (RA-8029); this
  // order means the row ends on the subscription being paid for.
  const turn = (sub: Stripe.Subscription) => (isRunningAddon(sub) ? 2 : isOver(sub) ? 0 : 1);
  listed.sort((a, b) => turn(a) - turn(b) || a.created - b.created);

  const on = new Set<string>();
  for (const sub of listed) {
    const { outcome, running, now } = await writeAsItIsNow(sub);
    const addon = `${now.metadata?.workspaceId}|${addonOf(now)?.sku}`;
    if (outcome !== "written") continue;
    if (running) on.add(addon);
    else on.delete(addon);
  }

  return { examined: listed.length, granted: on.size };
}

/**
 * Writes what a subscription says now. An event, a checkout and a list are each
 * a moment in the past, and the add-on can have been switched off since. So the
 * row is read, then Stripe is asked about the one subscription, and the write
 * needs the row unchanged in between. When it ends up off, another subscription
 * that is still paid for takes over.
 */
async function writeAsItIsNow(
  named: Stripe.Subscription,
  /** What the caller knows of it besides Stripe. */
  complete: (sub: Stripe.Subscription) => Stripe.Subscription = (sub) => sub,
): Promise<{ outcome: WriteOutcome; running: boolean; now: Stripe.Subscription }> {
  const sku = addonOf(named)?.sku;
  const workspaceId = named.metadata?.workspaceId;
  for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt += 1) {
    const row =
      sku && workspaceId
        ? await prisma.featureEntitlement.findUnique({
            where: { workspaceId_sku: { workspaceId, sku } },
            select: { updatedAt: true },
          })
        : null;
    const now = complete(await readOrEnded(named));
    const outcome = await writeAddonEntitlement(now, { row });
    if (outcome === "changed") continue;
    const running = isRunningAddon(now);
    if (outcome === "written" && !running) await handOverToRunningAddon(now);
    return { outcome, running, now };
  }
  throw new Error(`add-on ${sku} kept changing while Stripe was being read`);
}
