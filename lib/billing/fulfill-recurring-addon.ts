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
import { Prisma, type AddonSku } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { stripe } from "@/lib/stripe";
import {
  getRecurringAddon,
  getRecurringAddonBySubscriptionType,
} from "@/lib/billing/addon-registry";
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

/** A subscription that can never charge again. */
const isOver = (sub: Pick<Stripe.Subscription, "status">): boolean =>
  sub.status === "canceled" || sub.status === "incomplete_expired";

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
 */
type WriteOutcome = "not-an-addon" | "written" | "kept";
/** `running`: whether the subscription is paid for, as last read. */
type WriteResult = { outcome: WriteOutcome; running: boolean };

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
  return (await applyAndHandOver(subscription)) !== "not-an-addon";
}

/** One subscription on its own, from an event or a checkout. */
async function applyAndHandOver(
  subscription: Stripe.Subscription,
): Promise<WriteOutcome> {
  const { outcome, running } = await writeAddonEntitlement(subscription);
  if (outcome === "written" && !running)
    await handOverToRunningAddon(subscription);
  return outcome;
}

/**
 * RA-8029 — `ended` has just switched its row off. If the business still pays
 * for the same add-on through another subscription, that one takes the row. The
 * row is read before Stripe is, and the write needs it unchanged since, so an
 * event that lands in between is never overwritten from an old list.
 */
async function handOverToRunningAddon(
  ended: Stripe.Subscription,
): Promise<void> {
  const descriptor = getRecurringAddonBySubscriptionType(
    ended.metadata?.type ?? "",
  );
  const workspaceId = ended.metadata?.workspaceId;
  const customer =
    typeof ended.customer === "string" ? ended.customer : ended.customer?.id;
  if (!descriptor || !workspaceId || !customer) return;

  const row = await prisma.featureEntitlement.findUnique({
    where: { workspaceId_sku: { workspaceId, sku: descriptor.sku } },
    select: { active: true, updatedAt: true },
  });
  if (!row || row.active) return;

  const listed = await stripe.subscriptions.list({ customer, limit: 100 });
  const [newest] = listed.data
    .filter(
      (sub) =>
        isRunningAddon(sub) &&
        sub.id !== ended.id &&
        sub.metadata?.type === ended.metadata?.type &&
        sub.metadata?.workspaceId === workspaceId,
    )
    .sort((a, b) => b.created - a.created);
  if (!newest) return;
  if (descriptor.perSeat) {
    await writeSeatRow(newest, workspaceId, descriptor.sku);
    return;
  }

  await prisma.featureEntitlement.updateMany({
    where: {
      workspaceId,
      sku: descriptor.sku,
      active: false,
      updatedAt: row.updatedAt,
    },
    data: entitlementValues(newest, descriptor.perSeat),
  });
}

/**
 * The one way a seat subscription reaches its row, on or off. Events and lists can be
 * older than the row, so they only say which subscription to ask about: Stripe is asked
 * what it is now, and the write needs the row unchanged since before that. Otherwise a
 * late one undoes a payment and locks technicians, or brings cancelled seats back.
 */
async function writeSeatRow(
  subscription: Stripe.Subscription,
  workspaceId: string,
  sku: AddonSku,
): Promise<WriteResult> {
  for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt += 1) {
    const row = await prisma.featureEntitlement.findUnique({
      where: { workspaceId_sku: { workspaceId, sku } },
      select: { active: true, stripePriceId: true, stripeSubscriptionId: true, updatedAt: true },
    });
    const now = await stripe.subscriptions.retrieve(subscription.id).catch((error) => {
      // One Stripe no longer has is over.
      if ((error as { code?: string }).code !== "resource_missing") throw error;
      return { ...subscription, status: "canceled" as const };
    });
    const running = isRunningAddon(now);
    const facts = {
      workspaceId,
      sku,
      subscriptionId: subscription.id,
      customerId: typeof now.customer === "string" ? now.customer : (now.customer?.id ?? null),
      status: now.status,
    };
    const kept = { outcome: "kept" as const, running };
    const data = entitlementValues(now, true);

    if (!row) {
      const { count } = await prisma.featureEntitlement.createMany({
        data: [{ workspaceId, sku, ...data }],
        skipDuplicates: true,
      });
      if (count === 1) return { outcome: "written", running };
      continue;
    }
    if (isComplimentaryEntitlement(row)) {
      // RA-7721 — free stays free. Whether to cancel and refund is the owner's
      // decision (RULES.md #32), so it is surfaced, not actioned.
      if (running)
        console.error(
          "[recurring-addon] PAID SUBSCRIPTION ON A FREE FOUNDING TRIAL ADD-ON — needs owner review (cancel/refund)",
          facts,
        );
      return kept;
    }
    // D-029 — an abandoned or declined checkout must not lift the day 15 lock.
    if (!running && row.stripePriceId === TRIAL_SEAT_PRICE_ID) return kept;
    const other = row.stripeSubscriptionId !== subscription.id ? row.stripeSubscriptionId : null;
    // One that is over never replaces another, which may be unpaid and still charge.
    if (other && isOver(now)) return kept;
    const held = row.active ? other : null;
    if (held) {
      // RA-8029 — another running subscription holds it.
      const take =
        running &&
        (
          await maySubscriptionTakeAccount(
            { subscriptionId: held, subscriptionStatus: null },
            now,
            true,
            (id) => stripe.subscriptions.retrieve(id),
            isRunningAddon,
          )
        ).take;
      if (!take) {
        console.warn("[recurring-addon] another subscription holds the seats; not applied", {
          ...facts,
          heldSubscriptionId: held,
        });
        return kept;
      }
    }
    const { count } = await prisma.featureEntitlement.updateMany({
      where: { workspaceId, sku, updatedAt: row.updatedAt },
      data,
    });
    if (count === 1) return { outcome: "written", running };
  }
  throw new Error("the seat row kept changing while Stripe was being read; retry the delivery");
}

/**
 * The business's seat subscription that can still charge, if it has one: `paid`, or
 * `unpaid`. The row can't say: an unpaid one is not written over a free trial seat.
 */
export async function openSeatSubscription(
  customerId: string,
  workspaceId: string,
): Promise<"paid" | "unpaid" | null> {
  let found: "paid" | null = null;
  for (let after: string | undefined; ; ) {
    const page = await stripe.subscriptions.list({
      customer: customerId,
      status: "all",
      limit: 100,
      ...(after ? { starting_after: after } : {}),
    });
    for (const sub of page.data) {
      if (isOver(sub) || sub.metadata?.workspaceId !== workspaceId) continue;
      if (!getRecurringAddonBySubscriptionType(sub.metadata?.type ?? "")?.perSeat) continue;
      if (!isRunningAddon(sub)) return "unpaid";
      found = "paid";
    }
    after = page.data.at(-1)?.id;
    if (!page.has_more || !after) return found;
  }
}

/** The guarded write. The sync calls it directly: it applies running ones last. */
async function writeAddonEntitlement(
  subscription: Stripe.Subscription,
): Promise<WriteResult> {
  const subscriptionType = subscription.metadata?.type;
  if (!subscriptionType) return { outcome: "not-an-addon", running: false };

  const descriptor = getRecurringAddonBySubscriptionType(subscriptionType);
  if (!descriptor) return { outcome: "not-an-addon", running: false };

  const workspaceId = subscription.metadata?.workspaceId;
  if (!workspaceId) {
    // It IS one of our add-on events, but without a workspace we cannot grant
    // the entitlement. Log and claim it as ours so the caller does not
    // fall through to the base-plan handlers with an add-on subscription id.
    console.error(
      "[recurring-addon] subscription missing workspaceId metadata",
      subscription.id,
    );
    return { outcome: "kept", running: false };
  }

  if (descriptor.perSeat) return writeSeatRow(subscription, workspaceId, descriptor.sku);

  const active = isRunningAddon(subscription);
  const values = entitlementValues(subscription, descriptor.perSeat);

  // The row is this subscription's to write when nothing paid is on it.
  const notHeldByAnother: Prisma.FeatureEntitlementWhereInput[] = [
    { active: false },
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
        ],
      },
      data: values,
    });
    if ((await writeIfCurrent()).count > 0) return { outcome: "written", running: active };
    try {
      await prisma.featureEntitlement.create({
        data: { workspaceId, sku: descriptor.sku, ...values },
      });
    } catch (e) {
      if (!isUniqueConflict(e)) throw e;
      if ((await writeIfCurrent()).count > 0) return { outcome: "written", running: active };
      console.warn(
        isComplimentaryEntitlement(await readRow())
          ? "[recurring-addon] complimentary entitlement kept; subscription event not applied"
          : "[recurring-addon] entitlement is not held by this subscription; its ending was not applied",
        facts,
      );
      return { outcome: "kept", running: active };
    }
    return { outcome: "written", running: active };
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
          ],
        },
        create: { workspaceId, sku: descriptor.sku, ...values },
        update: values,
      });
      return { outcome: "written", running: active };
    } catch (e) {
      if (!isUniqueConflict(e)) throw e;
    }

    const current = await readRow();
    if (isComplimentaryEntitlement(current)) {
      // A paid subscription exists for an add-on this business holds free
      // (a checkout that completed after the Founding Trial grant). The free
      // row is kept; whether to cancel and refund the subscription is an
      // owner decision (RULES.md #32), so it is surfaced, not actioned.
      console.error(
        "[recurring-addon] PAID SUBSCRIPTION ON A FREE FOUNDING TRIAL ADD-ON — needs owner review (cancel/refund)",
        facts,
      );
      return { outcome: "kept", running: active };
    }

    replaceable = null;
    const held = current?.active ? current.stripeSubscriptionId : null;
    if (!current || !held || held === subscription.id) continue;
    const decision = await maySubscriptionTakeAccount(
      { subscriptionId: held, subscriptionStatus: null },
      subscription,
      true,
      (id) => stripe.subscriptions.retrieve(id),
      isRunningAddon,
    );
    if (!decision.take) {
      console.warn(
        "[recurring-addon] a newer subscription holds this entitlement; event not applied",
        { ...facts, heldSubscriptionId: held },
      );
      return { outcome: "kept", running: active };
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

  const subscription = await stripe.subscriptions.retrieve(subscriptionId);

  // Session metadata.type is "addon_subscription" (checkout marker) — NOT the
  // registry subscriptionType (e.g. "bookkeeping_addon"). Prefer the
  // Subscription's stamped type; if thin (local race), resolve via sku.
  const sku =
    subscription.metadata?.sku || session.metadata?.sku || undefined;
  const descriptorFromSku = sku ? getRecurringAddon(sku) : undefined;
  const subscriptionType =
    subscription.metadata?.type ||
    descriptorFromSku?.subscriptionType ||
    "";

  const workspaceId =
    subscription.metadata?.workspaceId ||
    session.metadata?.workspaceId ||
    "";

  const merged: Stripe.Subscription = {
    ...subscription,
    metadata: {
      ...subscription.metadata,
      type: subscriptionType,
      workspaceId,
      sku: sku || "",
      userId:
        subscription.metadata?.userId || session.metadata?.userId || "",
    },
  };

  const outcome = await applyAndHandOver(merged);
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
 * @returns number of recurring add-on subscriptions examined
 */
export async function syncRecurringAddonsFromStripe(
  stripeCustomerId: string,
): Promise<{ examined: number; granted: number }> {
  const listed = await stripe.subscriptions.list({
    customer: stripeCustomerId,
    status: "all",
    limit: 100,
  });

  let examined = 0;
  let granted = 0;

  // The newest live subscription goes last. Each write guards itself (RA-8029);
  // this order means the row ends on the subscription being paid for. Stripe
  // lists newest first.
  const oldestDeadToNewestLive = [...listed.data].sort(
    (a, b) =>
      Number(isRunningAddon(a)) - Number(isRunningAddon(b)) ||
      a.created - b.created,
  );

  for (const sub of oldestDeadToNewestLive) {
    const type = sub.metadata?.type;
    if (!type || !getRecurringAddonBySubscriptionType(type)) continue;
    examined += 1;
    const { outcome, running } = await writeAddonEntitlement(sub);
    if (outcome !== "written") continue;
    if (running) granted += 1;
    // It ended after the list was read, so one listed before it may have been passed over.
    else if (isRunningAddon(sub)) await handOverToRunningAddon(sub);
  }

  return { examined, granted };
}
