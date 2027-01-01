/**
 * RA-7721 / RA-7717 — Founding Trial grant.
 *
 * Founder ruling (27/09/2026): a Founding Trial business gets every technician
 * seat free and every add-on switched on, none of it charged.
 *
 * The grant is a set of FeatureEntitlement rows on the organisation owner's
 * oldest READY workspace — the same workspace `technicianSeatUsage` and
 * `/api/addons/checkout` (via getWorkspaceForUser) resolve for the owner —
 * marked active, with no Stripe subscription, and `stripePriceId` set to
 * COMPLIMENTARY_PRICE_ID. That marker is what keeps the grant free:
 *   - `/api/addons/checkout` refuses to sell an add-on held complimentary,
 *     and checks again after creating a session, withholding its link if
 *     the grant started or landed in between (foundingTrialAddonBlock);
 *   - `applyRecurringAddonSubscription` will not overwrite or deactivate it,
 *     so a checkout left open before the grant cannot replace it.
 * Nothing else reads `stripePriceId`, so the marker needs no schema change.
 *
 * A row already linked to a Stripe subscription is never written: each write
 * is a conditional update on `stripeSubscriptionId: null`, or a create that
 * loses cleanly to a concurrent Stripe write, so a paid row that appears
 * between planning and writing is skipped and reported, not overwritten.
 *
 * `runFoundingTrialGrant` checks Stripe first and writes the grant last, so it
 * is never applied while the business has add-on billing in flight, and there
 * is never a grant to undo (see there).
 *
 * Founder ruling 23/12/2026: the $99/month base plan is ALSO free for 90 days,
 * with full access (it was 60 days from 28/09/2026, and briefly 15), counted
 * from the grant, then $99/month. The base plan rides the existing trial: the
 * organisation owner's User row goes to TRIAL with trialEndsAt 90 days out
 * (members inherit it through getEffectiveSubscription), and report credits
 * are restored, because the day-16 lockout zeroed them. See
 * grantFoundingTrialBasePlan.
 *
 * Founder input 28/09/2026: the grant is only for a business whose ABN the
 * Australian Business Register confirmed during the signup walkthrough. There
 * is no "verified" column; the record of that confirmation is the ABR
 * HydrationJob (READY, payload from ABR) for the organisation, and it must
 * name the ABN the organisation holds now. See verifiedAbrEntity.
 */

import { randomUUID } from "node:crypto";
import {
  AddonSku,
  Prisma,
  type PrismaClient,
  type SubscriptionStatus,
} from "@prisma/client";
import { enrolWithGrant } from "@/lib/founding-trial/enrolment";
import { getRecurringAddonBySubscriptionType } from "./addon-registry";
import {
  COMPLIMENTARY_PRICE_ID,
  FOUNDING_TRIAL_ADDONS_GRANTED_EVENT,
  FOUNDING_TRIAL_GRANTED_EVENT,
  isComplimentaryEntitlement,
} from "./complimentary";
import { ownerAllows, type HolderAccount } from "./live-base-subscription";

export { COMPLIMENTARY_PRICE_ID, FOUNDING_TRIAL_GRANTED_EVENT, isComplimentaryEntitlement };

type GrantDb = PrismaClient | Prisma.TransactionClient;

/** Seat count for a Founding Trial: effectively unlimited, still an Int. */
export const FOUNDING_TRIAL_SEATS = 999;

export interface FoundingTrialGrantResult {
  workspaceId: string;
  /** SKUs written (or that would be written, on a dry run). */
  granted: AddonSku[];
  /** SKUs skipped because a Stripe subscription backs the row. */
  skippedPaid: AddonSku[];
  applied: boolean;
}

export class FoundingTrialGrantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FoundingTrialGrantError";
  }
}

/** RA-8664b: Stripe refused the API key itself (expired, revoked, or lacking permission). */
export function isStripeKeyRefused(err: unknown): boolean {
  const type = (err as { type?: unknown } | null)?.type;
  return type === "StripeAuthenticationError" || type === "StripePermissionError";
}

/** RA-8664b: what RestoreAssist's own records hold of Stripe for a business. */
export type StripeHistory =
  | "linked_customer"
  | "workspace_customer"
  | "linked_subscription"
  | "recent_account_deletion";

/**
 * An unfinished Checkout expires within 24 hours of being created. A payer
 * deleted in that window can leave one open with no record left in the
 * database, so any deletion this recent keeps the grant waiting on Stripe.
 * The extra hour is margin.
 */
export const ACCOUNT_DELETION_WINDOW_MS = 25 * 60 * 60 * 1000;

/**
 * RA-8664b: Stripe refused the API key, and the database shows Stripe billing
 * for this business, so its add-on billing could not be checked at all.
 */
export class FoundingTrialBillingUncheckedError extends Error {
  readonly stripeError: unknown;
  readonly history: StripeHistory[];
  constructor(stripeError: unknown, history: StripeHistory[]) {
    super(
      "Stripe refused the API key and this business has Stripe billing on record, so its add-on billing could not be checked.",
    );
    this.name = "FoundingTrialBillingUncheckedError";
    this.stripeError = stripeError;
    this.history = history;
  }
}

/**
 * RA-8664b: the Stripe billing RestoreAssist's own records hold for this
 * business; empty when there is none. Read only when Stripe refuses the key.
 *
 * Why the records can stand in for Stripe then: add-on Checkout saves the
 * buyer's Stripe customer id on their user before it creates a session
 * (/api/addons/checkout), and fulfilment saves the subscription id on the
 * add-on row (fulfill-recurring-addon). With the key refused, the app cannot
 * create a session at all. So every add-on payment the app started leaves a
 * customer id on someone who could pay for this workspace (its owner, any
 * member in any status, any user of the organisation, the workspace itself),
 * or a subscription id on one of its rows, unless the payer has since been
 * deleted: an account deleted inside ACCOUNT_DELETION_WINDOW_MS counts too.
 * Named limit: a payer deleted longer ago whose subscription completed but
 * whose webhook never landed leaves no record here.
 */
export async function stripeHistoryOnRecord(
  db: GrantDb,
  scope: { organizationId: string; workspaceId: string; ownerId: string },
  now: Date,
): Promise<StripeHistory[]> {
  const notNull = { not: null };
  const [customers, workspaceCustomer, linked, deletions] = await Promise.all([
    db.user.count({
      where: {
        stripeCustomerId: notNull,
        OR: [
          { id: scope.ownerId },
          { organizationId: scope.organizationId },
          { workspaceMemberships: { some: { workspaceId: scope.workspaceId } } },
        ],
      },
    }),
    db.workspace.count({
      where: { id: scope.workspaceId, stripeCustomerId: notNull },
    }),
    db.featureEntitlement.count({
      where: { workspaceId: scope.workspaceId, stripeSubscriptionId: notNull },
    }),
    db.securityEvent.count({
      where: {
        eventType: "ACCOUNT_DELETED",
        createdAt: { gte: new Date(now.getTime() - ACCOUNT_DELETION_WINDOW_MS) },
      },
    }),
  ]);
  const history: StripeHistory[] = [];
  if (customers > 0) history.push("linked_customer");
  if (workspaceCustomer > 0) history.push("workspace_customer");
  if (linked > 0) history.push("linked_subscription");
  if (deletions > 0) history.push("recent_account_deletion");
  return history;
}

/**
 * Stripe billing for this business that the grant would collide with: a
 * Checkout not yet finished, or a live subscription that RestoreAssist does
 * not record yet (its checkout completed but the webhook has not landed). It
 * covers add-ons and the owner's monthly plan, whose Checkout fixed its first
 * charge from the trial as it stood before the grant. Either one would leave
 * the business paying for something it holds free, so the grant refuses while
 * any exist and names them.
 */
export interface BillingConflict {
  kind: "open_checkout" | "live_subscription";
  id: string;
  customer: string | null;
  sku: string | null;
}

type Metadata = Record<string, string> | null | undefined;

export type BillingReader = {
  checkout: {
    sessions: {
      list(params: {
        status: "open";
        limit: number;
      }): AsyncIterable<{
        id: string;
        mode?: string | null;
        customer: string | { id: string } | null;
        metadata?: Metadata;
      }>;
    };
  };
  subscriptions: {
    retrieve(id: string): Promise<{ status: string }>;
    list(params: { limit: number }): AsyncIterable<{
      id: string;
      status: string;
      customer: string | { id: string };
      metadata?: Metadata;
    }>;
  };
};

/** Subscription states that can no longer charge. */
const FINISHED_SUBSCRIPTION = new Set(["canceled", "incomplete_expired"]);

const customerId = (c: string | { id: string } | null) =>
  typeof c === "string" ? c : (c?.id ?? null);

/**
 * Read-only: nothing is expired, cancelled or refunded.
 *
 * Both lists run across the whole Stripe account, not per customer, and keep
 * what Checkout stamped with this workspace id. A payer the database can no
 * longer name (a removed member, a deleted user, a replaced customer id) is
 * still found, and a list reads current state where Stripe's search index
 * can trail. Every add-on Checkout the app creates carries the workspace id
 * (/api/addons/checkout), and an unfinished session expires within 24 hours,
 * so every live add-on session carries it.
 *
 * The monthly plan is matched on `owner` instead: /api/create-checkout-session
 * stamps its session and subscription with the buyer's user id and no `type`,
 * and only the owner may buy it. An older plan may name nobody and be on an
 * earlier price, so on the owner's Stripe customer every subscription counts
 * except a registered add-on or one that names another user: monthly checkout's
 * own rule for a plan already held. It only stops the grant, so it is wider
 * than isProvenHolder, which decides what may be ended or refunded. Any open
 * subscription checkout there that names nobody counts too: the list does not
 * say what it sells, so the grant waits until it is settled.
 *
 * `unfinished`, when given, is filled with the id of every subscription in the
 * account that can still charge.
 */
export async function addonBillingConflicts(
  stripe: BillingReader,
  workspaceId: string,
  linkedSubscriptionIds: ReadonlySet<string>,
  owner?: HolderAccount,
  unfinished?: Set<string>,
): Promise<BillingConflict[]> {
  const conflicts: BillingConflict[] = [];
  const isOwnersPlan = (m: Metadata) => !!owner && !m?.type && m?.userId === owner.id;
  for await (const s of stripe.checkout.sessions.list({
    status: "open",
    limit: 100,
  })) {
    const m = s.metadata;
    const addon = m?.type === "addon_subscription" && m.workspaceId === workspaceId;
    const untagged =
      !!owner?.stripeCustomerId &&
      !m?.type &&
      !m?.userId &&
      customerId(s.customer) === owner.stripeCustomerId;
    const plan = s.mode === "subscription" && (isOwnersPlan(m) || untagged);
    if (!addon && !plan) continue;
    conflicts.push({
      kind: "open_checkout",
      id: s.id,
      customer: customerId(s.customer),
      sku: m?.sku ?? null,
    });
  }
  // Without a status filter Stripe lists every subscription not cancelled.
  for await (const sub of stripe.subscriptions.list({ limit: 100 })) {
    if (FINISHED_SUBSCRIPTION.has(sub.status)) continue;
    unfinished?.add(sub.id);
    const m = sub.metadata;
    const isAddon = !!getRecurringAddonBySubscriptionType(m?.type ?? "");
    const addon = isAddon && m?.workspaceId === workspaceId;
    const onOwnersCustomer =
      !!owner?.stripeCustomerId && customerId(sub.customer) === owner.stripeCustomerId;
    const plan =
      !isAddon &&
      !!owner &&
      ownerAllows({ metadata: m }, owner.id) &&
      (m?.userId === owner.id || onOwnersCustomer);
    if (!addon && !plan) continue;
    if (linkedSubscriptionIds.has(sub.id)) continue;
    if (sub.id === owner?.subscriptionId) continue;
    conflicts.push({
      kind: "live_subscription",
      id: sub.id,
      customer: customerId(sub.customer),
      sku: m?.sku ?? null,
    });
  }
  return conflicts;
}

type BillingScope = { organizationId: string; workspaceId: string; ownerId: string };

/** Who answered the billing check: Stripe, or (RA-8664b) the database. */
export type BillingCheckedBy = "stripe" | "database";

/**
 * Stripe first, always. Only when Stripe refuses the API key itself does the
 * database answer, and only when it holds no Stripe billing for the business;
 * otherwise the check fails (FoundingTrialBillingUncheckedError). Any other
 * Stripe error propagates unchanged.
 */
async function currentConflicts(
  db: GrantDb,
  stripe: BillingReader,
  scope: BillingScope,
  now: Date | undefined,
): Promise<BillingCheck & { checkedBy: BillingCheckedBy }> {
  try {
    return {
      ...(await stripeConflicts(db, stripe, scope)),
      checkedBy: "stripe",
    };
  } catch (err) {
    if (!isStripeKeyRefused(err)) throw err;
    const history = await stripeHistoryOnRecord(db, scope, now ?? new Date());
    if (history.length) throw new FoundingTrialBillingUncheckedError(err, history);
    return { conflicts: [], endedSubscriptionIds: [], checkedBy: "database" };
  }
}

type BillingCheck = {
  conflicts: BillingConflict[];
  /** Subscriptions on this workspace's add-ons that Stripe says have ended. */
  endedSubscriptionIds: string[];
};

async function stripeConflicts(
  db: GrantDb,
  stripe: BillingReader,
  { workspaceId, ownerId }: BillingScope,
): Promise<BillingCheck> {
  const owner = await db.user.findUnique({
    where: { id: ownerId },
    select: { subscriptionId: true, stripeCustomerId: true },
  });
  const rows = await db.featureEntitlement.findMany({
    where: { workspaceId },
    select: { stripeSubscriptionId: true },
  });
  const linked = new Set(
    rows
      .map((r) => r.stripeSubscriptionId)
      .filter((id): id is string => !!id),
  );
  const unfinished = new Set<string>();
  const conflicts = await addonBillingConflicts(
    stripe,
    workspaceId,
    linked,
    {
      id: ownerId,
      subscriptionId: owner?.subscriptionId ?? null,
      stripeCustomerId: owner?.stripeCustomerId ?? null,
    },
    unfinished,
  );
  // Being missing from the list is not proof that a subscription has ended, and
  // neither is an add-on being switched off (that can mean unpaid). The grant
  // drops the link to an ended one, so Stripe is asked for each by name.
  const endedSubscriptionIds: string[] = [];
  for (const id of linked) {
    if (!unfinished.has(id) && (await finishedInStripe(stripe, id))) {
      endedSubscriptionIds.push(id);
    }
  }
  return { conflicts, endedSubscriptionIds };
}

/** Only Stripe's own finished status counts; one it does not know stays paid. */
async function finishedInStripe(stripe: BillingReader, id: string): Promise<boolean> {
  try {
    return FINISHED_SUBSCRIPTION.has((await stripe.subscriptions.retrieve(id)).status);
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code === "resource_missing") return false;
    throw err;
  }
}

/**
 * How long a run holds the workspace's add-on checkout before it checks Stripe
 * again and writes the grant. Correctness does not rest on this wait. Checkout
 * re-reads the hold after creating a session, so a session created after the
 * hold committed never has its link handed out; one created before is already
 * listable when the second check runs. The wait is margin, letting a request
 * already under way finish so the second check sees its outcome.
 */
export const GRANT_SETTLE_MS = 5 * 60 * 1000;

export type FoundingTrialRunOutcome =
  | {
      status: "unverified_abn";
      organizationId: string;
      reason: string;
      /** True when a founder override with a recorded reason may grant it. */
      overridable: boolean;
    }
  | { status: "identity_changed"; organizationId: string; reason: string }
  /** Another grant holds the workspace, or this one lost its hold; nothing written. */
  | { status: "in_progress"; organizationId: string; reason: string }
  | { status: "refused"; workspaceId: string; conflicts: BillingConflict[] }
  | {
      status: "dry_run" | "granted";
      entity: VerifiedAbrEntity;
      result: FoundingTrialGrantResult;
      basePlan: FoundingTrialBasePlanResult;
      /** RA-8664b: "database" when Stripe refused the key for either check. */
      billingCheckedBy: BillingCheckedBy;
    };

/**
 * The business the operator confirmed on Preview. Apply is refused unless the
 * locked, re-verified business is still exactly this one (review r3
 * P1-PREVIEW-IDENTITY-NOT-BOUND).
 */
export interface ConfirmedBusiness {
  organizationId: string;
  abn: string;
  legalName: string;
}

const IDENTITY_CHANGED =
  "The business's details changed after Preview. Preview again before applying.";

const GRANT_IN_PROGRESS =
  "Another grant for this business's owner is still being checked. Nothing " +
  "was written. Preview again in a few minutes.";
const OWNER_CHANGED =
  "The owner's account changed while the grant was being written. Nothing was " +
  "written. Preview again.";
const GRANT_HOLD_LOST =
  "This grant took too long and was stopped. Nothing was written. Preview again.";

/**
 * How long past its settle wait a run may keep its hold. A run that died
 * leaves nothing granted, only a hold that ends by itself.
 */
const GRANT_HOLD_MARGIN_MS = 15 * 60 * 1000;
/**
 * The grant must land this long before its hold ends, so checkout never reads
 * the hold as over while the grant is still committing.
 */
const GRANT_HOLD_FENCE_MS = 60 * 1000;

const grantHoldKey = (workspaceId: string) => `founding-trial-grant:${workspaceId}`;

/**
 * Hold a workspace's add-on checkout while a grant is checked. One run per
 * workspace, so also per owner: every business of one owner resolves to the
 * same workspace and base plan. It is a row, not a database lock, because the
 * settle wait runs outside any transaction. The unique key makes the insert
 * the check: a concurrent insert waits for this one, then writes nothing.
 */
async function takeGrantHold(
  db: PrismaClient,
  workspaceId: string,
  token: string,
  settleMs: number,
): Promise<boolean> {
  const cacheKey = grantHoldKey(workspaceId);
  const now = Date.now();
  await db.idempotencyRecord.deleteMany({
    where: { cacheKey, expiresAt: { lt: new Date(now) } },
  });
  const taken = await db.idempotencyRecord.createMany({
    data: [
      {
        cacheKey,
        scope: "founding-trial-grant",
        key: workspaceId,
        fingerprint: token,
        expiresAt: new Date(now + settleMs + GRANT_HOLD_MARGIN_MS),
      },
    ],
    skipDuplicates: true,
  });
  return taken.count === 1;
}

/**
 * End this run's hold in the transaction that writes the grant. False when the
 * hold is gone or about to end: another run may own the workspace, or checkout
 * may be selling again, so the caller must write nothing.
 */
async function spendGrantHold(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  token: string,
): Promise<boolean> {
  const spent = await tx.idempotencyRecord.deleteMany({
    where: {
      cacheKey: grantHoldKey(workspaceId),
      fingerprint: token,
      expiresAt: { gt: new Date(Date.now() + GRANT_HOLD_FENCE_MS) },
    },
  });
  return spent.count === 1;
}

/**
 * End the hold of a run that grants nothing. Best effort: a hold that cannot
 * be deleted ends by itself, and until then only delays the next grant and
 * add-on checkout.
 */
async function dropGrantHold(
  db: PrismaClient,
  workspaceId: string,
  token: string,
): Promise<void> {
  try {
    await db.idempotencyRecord.deleteMany({
      where: { cacheKey: grantHoldKey(workspaceId), fingerprint: token },
    });
  } catch (err) {
    console.error("[founding-trial] could not end the grant hold", workspaceId, err);
  }
}

/**
 * Why add-on checkout must not sell this add-on: the workspace holds it free,
 * or a grant is being checked right now. The hold is read before the row: the
 * grant ends its hold and writes the row in one transaction, so a reader that
 * finds no hold afterwards finds the row.
 */
export async function foundingTrialAddonBlock(
  db: GrantDb,
  workspaceId: string,
  sku: AddonSku,
): Promise<"held_free" | "grant_in_progress" | null> {
  const hold = await db.idempotencyRecord.findUnique({
    where: { cacheKey: grantHoldKey(workspaceId) },
    select: { expiresAt: true },
  });
  if (hold && hold.expiresAt.getTime() > Date.now()) return "grant_in_progress";
  const row = await db.featureEntitlement.findUnique({
    where: { workspaceId_sku: { workspaceId, sku } },
    select: { stripePriceId: true },
  });
  return isComplimentaryEntitlement(row) ? "held_free" : null;
}

/**
 * True while a grant is being checked for a business of this owner. Monthly
 * plan checkout asks, because its first charge date comes from the trial the
 * grant is about to change. Read this before the owner's row: the grant ends
 * its hold and moves the trial in one transaction, so a reader that finds no
 * hold afterwards finds the new trial.
 *
 * `workspaceIds` adds businesses a purchase is for that the buyer may not own:
 * an add-on can be bought by a member.
 */
export async function foundingTrialGrantInProgress(
  db: GrantDb,
  ownerId: string,
  workspaceIds: readonly string[] = [],
): Promise<boolean> {
  const owned = await db.workspace.findMany({
    where: { ownerId },
    select: { id: true },
  });
  const ids = new Set([...owned.map((w) => w.id), ...workspaceIds]);
  if (ids.size === 0) return false;
  const hold = await db.idempotencyRecord.findFirst({
    where: {
      cacheKey: { in: [...ids].map(grantHoldKey) },
      expiresAt: { gt: new Date() },
    },
    select: { id: true },
  });
  return hold !== null;
}

/**
 * The business the grant is for. `source` says who vouched for it: the
 * Australian Business Register at signup, or the founder on an override
 * (RA-8664), in which case the name is the one the business entered.
 */
export interface VerifiedAbrEntity {
  abn: string;
  legalName: string;
  tradingNames: string[];
  source: "abr" | "founder_override";
}

/**
 * Why there is no ABR-confirmed identity. Only `not_confirmed` (the lookup
 * never finished: no job, still running, or it errored) may be overridden.
 * A register answer that names a different ABN, or a cancelled one, never is.
 */
export type AbrRefusal =
  | "no_organisation"
  | "no_abn"
  | "not_confirmed"
  | "different_abn"
  | "cancelled"
  | "no_entity_name";

type IdentityCheck =
  | { ok: true; entity: VerifiedAbrEntity }
  | { ok: false; reason: string; code: AbrRefusal };

const digitsOnly = (v: unknown) =>
  typeof v === "string" ? v.replace(/\D/g, "") : "";

/**
 * The ABR-confirmed identity of an organisation, or why there is none.
 * Fails closed: no ABN, no ABR lookup, a lookup that did not succeed, a
 * lookup for a different ABN than the one held now, or a cancelled ABN all
 * refuse. Nothing here calls ABR; it reads what the signup walkthrough stored.
 */
export async function verifiedAbrEntity(
  db: GrantDb,
  organizationId: string,
): Promise<IdentityCheck> {
  const org = await db.organization.findUnique({
    where: { id: organizationId },
    select: { abn: true },
  });
  if (!org) {
    return { ok: false, code: "no_organisation", reason: `No organisation with id ${organizationId}` };
  }
  const abn = digitsOnly(org.abn);
  if (abn.length !== 11) {
    return { ok: false, code: "no_abn", reason: "This business has no ABN on record." };
  }
  const job = await db.hydrationJob.findUnique({
    where: { organizationId_kind: { organizationId, kind: "ABR" } },
    select: { status: true, payload: true },
  });
  if (!job || job.status !== "READY" || !job.payload) {
    return {
      ok: false,
      code: "not_confirmed",
      reason: "The Australian Business Register has not confirmed this business's ABN.",
    };
  }
  const p = job.payload as Record<string, unknown>;
  if (digitsOnly(p.abn) !== abn) {
    return {
      ok: false,
      code: "different_abn",
      reason: "The ABN on this business is not the one the Australian Business Register confirmed.",
    };
  }
  if (p.status !== "ACTIVE") {
    return {
      ok: false,
      code: "cancelled",
      reason: "The Australian Business Register lists this ABN as cancelled.",
    };
  }
  if (typeof p.legalName !== "string" || !p.legalName) {
    return {
      ok: false,
      code: "no_entity_name",
      reason: "The Australian Business Register record has no entity name.",
    };
  }
  const tradingNames = Array.isArray(p.tradingNames)
    ? p.tradingNames.filter((n): n is string => typeof n === "string")
    : [];
  return {
    ok: true,
    entity: { abn, legalName: p.legalName, tradingNames, source: "abr" },
  };
}

/**
 * RA-8664 founder ruling (28/11/2026): a named business whose ABN check did
 * not complete may get the grant on a founder override, with the reason
 * recorded. The reason is written as a SubscriptionEvent on the owner in the
 * same transaction as the grant, so it exists exactly when the grant does.
 */
export interface FoundingTrialAbnOverride {
  reason: string;
  operatorUserId: string;
}

export const ABN_OVERRIDE_MIN_REASON = 20;
export const ABN_OVERRIDE_EVENT = "FOUNDING_TRIAL_ABN_OVERRIDE";
export const ABN_OVERRIDE_REVERTED_EVENT = "FOUNDING_TRIAL_ABN_OVERRIDE_REVERTED";

/**
 * The identity the grant is bound to: the ABR-confirmed one, or, with an
 * override and only for a lookup that never finished, the ABN and name the
 * business holds on its own record. A different or cancelled ABN still
 * refuses, override or not.
 */
async function grantIdentity(
  db: GrantDb,
  organizationId: string,
  override: FoundingTrialAbnOverride | undefined,
): Promise<IdentityCheck> {
  const verified = await verifiedAbrEntity(db, organizationId);
  if (verified.ok || verified.code !== "not_confirmed" || !override) return verified;
  if (override.reason.trim().length < ABN_OVERRIDE_MIN_REASON) {
    return {
      ok: false,
      code: "not_confirmed",
      reason: `A founder override needs a reason of at least ${ABN_OVERRIDE_MIN_REASON} characters.`,
    };
  }
  const org = await db.organization.findUnique({
    where: { id: organizationId },
    select: { abn: true, legalName: true, name: true },
  });
  const legalName = org?.legalName?.trim() || org?.name?.trim() || "";
  if (!org || !legalName) return verified;
  return {
    ok: true,
    entity: {
      abn: digitsOnly(org.abn),
      legalName,
      tradingNames: [],
      source: "founder_override",
    },
  };
}

/**
 * Whether this owner was granted a Founding Trial. Says nothing about whether
 * it is still running: callers check the trial's status and end date too.
 * Grants made before the event existed are known by their complimentary rows.
 */
export async function ownerHasFoundingTrial(
  db: GrantDb,
  ownerId: string,
): Promise<boolean> {
  const row = await db.featureEntitlement.findFirst({
    where: {
      stripePriceId: COMPLIMENTARY_PRICE_ID,
      active: true,
      workspace: { ownerId },
    },
    select: { id: true },
  });
  if (row) return true;
  const event = await db.subscriptionEvent.findFirst({
    where: { userId: ownerId, eventType: FOUNDING_TRIAL_GRANTED_EVENT },
    select: { id: true },
  });
  return event !== null;
}

/** Length of the free base plan for a Founding Trial business. */
export const FOUNDING_TRIAL_BASE_PLAN_DAYS = 90;

/**
 * Report credits for a Founding Trial: effectively unlimited, like the seats,
 * because the trial is full access (founder ruling 23/12/2026). Stated here,
 * not read from PRICING_CONFIG.free, so a limit on the public free trial never
 * closes report creation to these businesses.
 */
export const FOUNDING_TRIAL_REPORT_CREDITS = 999;

export interface FoundingTrialBasePlanResult {
  ownerId: string;
  /**
   * extended          owner is (or, on a dry run, would be) on TRIAL to trialEndsAt
   * kept_longer       an existing trial already runs past 90 days; its end
   *                   date is kept, and its report credits are still raised
   *                   to the Founding Trial's
   * skipped_paying    the owner pays for the base plan (or has a Stripe
   *                   subscription, or a non-trial status); left alone
   * skipped_lifetime  lifetime access; left alone
   * skipped_changed   the row changed between read and write; nothing written
   */
  outcome:
    | "extended"
    | "kept_longer"
    | "skipped_paying"
    | "skipped_lifetime"
    | "skipped_changed";
  trialEndsAt: Date | null;
  applied: boolean;
}

const TRIAL_STATUSES: SubscriptionStatus[] = ["TRIAL", "EXPIRED"];

/**
 * Put the owner on the base plan, free, until 90 days from `now`.
 * A trial already running longer keeps its end date but still gets the report
 * credits. The credits are a floor, not a top-up: running the grant again
 * restores them to the floor, on either path, because the trial is full access.
 * Never shortens a longer trial, never touches a Stripe payer, lifetime access,
 * or any status other than TRIAL / EXPIRED / none. The write is one
 * conditional update carrying every one of those guards, so a subscription or
 * a longer trial that lands after the read is not overwritten.
 */
export async function grantFoundingTrialBasePlan(
  db: GrantDb,
  ownerId: string,
  opts: { apply: boolean; now?: Date },
): Promise<FoundingTrialBasePlanResult> {
  const now = opts.now ?? new Date();
  const end = new Date(
    now.getTime() + FOUNDING_TRIAL_BASE_PLAN_DAYS * 24 * 60 * 60 * 1000,
  );
  const base = { ownerId, applied: opts.apply };

  const owner = await db.user.findUnique({
    where: { id: ownerId },
    select: {
      subscriptionStatus: true,
      trialEndsAt: true,
      creditsRemaining: true,
      subscriptionId: true,
      lifetimeAccess: true,
    },
  });
  if (!owner) {
    throw new FoundingTrialGrantError(`No owner user with id ${ownerId}`);
  }
  if (owner.lifetimeAccess) {
    return { ...base, outcome: "skipped_lifetime", trialEndsAt: owner.trialEndsAt };
  }
  if (
    owner.subscriptionId ||
    (owner.subscriptionStatus !== null &&
      !TRIAL_STATUSES.includes(owner.subscriptionStatus))
  ) {
    return { ...base, outcome: "skipped_paying", trialEndsAt: owner.trialEndsAt };
  }
  const longerEnd =
    owner.subscriptionStatus === "TRIAL" &&
    owner.trialEndsAt &&
    owner.trialEndsAt.getTime() >= end.getTime()
      ? owner.trialEndsAt
      : null;
  const outcome = longerEnd ? ("kept_longer" as const) : ("extended" as const);
  const trialEndsAt = longerEnd ?? end;

  const creditsRemaining = Math.max(
    owner.creditsRemaining ?? 0,
    FOUNDING_TRIAL_REPORT_CREDITS,
  );
  const nothingToWrite =
    longerEnd !== null && owner.creditsRemaining === creditsRemaining;
  if (!opts.apply || nothingToWrite) {
    return { ...base, outcome, trialEndsAt };
  }

  const updated = await db.user.updateMany({
    where: {
      id: ownerId,
      subscriptionId: null,
      // Compare-and-set: the floor was computed from this balance, so a report
      // charged or refunded since the read makes the write skip, not clobber.
      creditsRemaining: owner.creditsRemaining,
      AND: [
        { OR: [{ lifetimeAccess: null }, { lifetimeAccess: false }] },
        {
          OR: [
            { subscriptionStatus: null },
            { subscriptionStatus: { in: TRIAL_STATUSES } },
          ],
        },
        longerEnd
          ? { subscriptionStatus: "TRIAL", trialEndsAt: longerEnd }
          : { OR: [{ trialEndsAt: null }, { trialEndsAt: { lt: end } }] },
      ],
    },
    data: { subscriptionStatus: "TRIAL", trialEndsAt, creditsRemaining },
  });
  if (updated.count !== 1) {
    return { ...base, outcome: "skipped_changed", trialEndsAt: null };
  }
  return { ...base, outcome, trialEndsAt };
}

/**
 * Check Stripe, hold the workspace's add-on and plan checkout, wait (GRANT_SETTLE_MS),
 * check Stripe again, and only then write the grant, in the same transaction
 * that ends the hold. From the moment the hold commits, checkout refuses every
 * add-on (409) and withholds the link of any session it created after that
 * instant, so a payable conflict can only be a session created before the
 * hold; the second check sees it and nothing is granted. The business is never
 * left holding a free add-on it is also paying for, a run that stops part-way
 * has granted nothing, and the grant touches nothing in Stripe.
 */
export async function runFoundingTrialGrant(deps: {
  db: PrismaClient;
  stripe: BillingReader;
  organizationId: string;
  apply: boolean;
  settleMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: Date;
  /** What the operator saw on Preview; when absent, the check below. */
  confirmed?: ConfirmedBusiness;
  /** RA-8664: founder override for an ABN check that never completed. */
  abnOverride?: FoundingTrialAbnOverride;
}): Promise<FoundingTrialRunOutcome> {
  const { db, stripe, organizationId, apply, confirmed, abnOverride } = deps;
  if (confirmed && confirmed.organizationId !== organizationId) {
    return { status: "identity_changed", organizationId, reason: IDENTITY_CHANGED };
  }
  const verified = await grantIdentity(db, organizationId, abnOverride);
  if (!verified.ok) {
    return {
      status: "unverified_abn",
      organizationId,
      reason: verified.reason,
      overridable: verified.code === "not_confirmed",
    };
  }
  const { entity } = verified;
  const workspaceId = await grantWorkspaceId(db, organizationId);
  const ownerId = await organisationOwnerId(db, organizationId);

  const scope = { organizationId, workspaceId, ownerId };
  const before = await currentConflicts(db, stripe, scope, deps.now);
  if (before.conflicts.length) {
    return { status: "refused", workspaceId, conflicts: before.conflicts };
  }
  // The grant is pinned to the workspace both checks cover, so it cannot land
  // on a different one if another of the owner's workspaces turns READY.
  if (!apply) {
    const result = await grantFoundingTrial(db, organizationId, {
      apply: false,
      expectWorkspaceId: workspaceId,
      endedSubscriptionIds: before.endedSubscriptionIds,
    });
    const basePlan = await grantFoundingTrialBasePlan(db, ownerId, {
      apply: false,
      now: deps.now,
    });
    return {
      status: "dry_run",
      entity,
      result,
      basePlan,
      billingCheckedBy: before.checkedBy,
    };
  }

  const settleMs = deps.settleMs ?? GRANT_SETTLE_MS;
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const token = randomUUID();
  if (!(await takeGrantHold(db, workspaceId, token, settleMs))) {
    return { status: "in_progress", organizationId, reason: GRANT_IN_PROGRESS };
  }
  try {
    await sleep(settleMs);
    const after = await currentConflicts(db, stripe, scope, deps.now);
    if (after.conflicts.length) {
      return { status: "refused", workspaceId, conflicts: after.conflicts };
    }
    const written = await writeGrant(after.endedSubscriptionIds);
    if (!written.ok) {
      return written.status === "unverified_abn"
        ? {
            status: written.status,
            organizationId,
            reason: written.reason,
            overridable: written.overridable,
          }
        : { status: written.status, organizationId, reason: written.reason };
    }
    return {
      status: "granted",
      // As re-read in the write: the register may have answered meanwhile.
      entity: written.entity,
      result: written.result,
      basePlan: written.basePlan,
      billingCheckedBy:
        before.checkedBy === "stripe" && after.checkedBy === "stripe" ? "stripe" : "database",
    };
  } finally {
    // Already gone after a grant; otherwise this run granted nothing.
    await dropGrantHold(db, workspaceId, token);
  }

  function writeGrant(endedSubscriptionIds: string[]) {
    return db.$transaction(async (tx) => {
      if (!(await spendGrantHold(tx, workspaceId, token))) {
        return { ok: false as const, status: "in_progress" as const, reason: GRANT_HOLD_LOST };
      }
      // The ABR check above ran before the Stripe reads. Lock the organisation
      // and its ABR lookup for the rest of this transaction, then check again,
      // so a setup/hydrate or setup/state write cannot swap the ABN or fail the
      // lookup between the check and the grant (review r1 P1-ABR-IDENTITY-RACE).
      await tx.$queryRaw(
        Prisma.sql`SELECT "id" FROM "Organization" WHERE "id" = ${organizationId} FOR UPDATE`,
      );
      await tx.$queryRaw(
        Prisma.sql`SELECT "id" FROM "HydrationJob" WHERE "organizationId" = ${organizationId} AND "kind" = 'ABR' FOR UPDATE`,
      );
      // Lock the owner too, so a trial that expires or a report charged at this
      // moment is either already in the row read below or waits for the grant.
      await tx.$queryRaw(
        Prisma.sql`SELECT "id" FROM "User" WHERE "id" = ${ownerId} FOR UPDATE`,
      );
      // The base plan goes to the owner this run checked, so that person must
      // still own the business. The workspace is locked for the same reason:
      // grantFoundingTrial below finds it by its owner and writes only to the
      // one that was checked, and its owner cannot change after that read.
      await tx.$queryRaw(
        Prisma.sql`SELECT "id" FROM "Workspace" WHERE "id" = ${workspaceId} FOR UPDATE`,
      );
      if ((await organisationOwnerId(tx, organizationId)) !== ownerId) {
        return { ok: false as const, status: "identity_changed" as const, reason: IDENTITY_CHANGED };
      }
      const still = await grantIdentity(tx, organizationId, abnOverride);
      if (!still.ok) {
        return {
          ok: false as const,
          status: "unverified_abn" as const,
          reason: still.reason,
          overridable: still.code === "not_confirmed",
        };
      }
      // Bound to what the operator confirmed on Preview, or, with no preview,
      // to what this run checked before the Stripe reads.
      const expected = confirmed ?? entity;
      if (
        still.entity.abn !== expected.abn ||
        still.entity.legalName !== expected.legalName
      ) {
        return { ok: false as const, status: "identity_changed" as const, reason: IDENTITY_CHANGED };
      }
      const result = await grantFoundingTrial(tx, organizationId, {
        apply: true,
        expectWorkspaceId: workspaceId,
        endedSubscriptionIds,
      });
      const basePlan = await grantFoundingTrialBasePlan(tx, ownerId, {
        apply: true,
        now: deps.now,
      });
      if (basePlan.outcome === "skipped_changed") {
        // Throwing rolls back the add-ons too: never half a grant.
        throw new FoundingTrialGrantError(OWNER_CHANGED);
      }
      if (basePlan.outcome === "extended" || basePlan.outcome === "kept_longer") {
        await tx.subscriptionEvent.create({
          data: {
            userId: ownerId,
            eventType: FOUNDING_TRIAL_GRANTED_EVENT,
            payload: {
              organizationId,
              workspaceId,
              trialEndsAt: basePlan.trialEndsAt?.toISOString() ?? null,
            },
          },
        });
      } else if (result.granted.length > 0) {
        await tx.subscriptionEvent.create({
          data: {
            userId: ownerId,
            eventType: FOUNDING_TRIAL_ADDONS_GRANTED_EVENT,
            payload: { organizationId, workspaceId },
          },
        });
      }
      // On the programme exactly when it holds the trial: end-of-trial notices
      // and weekly feedback start with the grant (founder ruling 23/12/2026).
      await enrolWithGrant(tx, organizationId, basePlan, deps.now ?? new Date());
      if (still.entity.source === "founder_override" && abnOverride) {
        await tx.subscriptionEvent.create({
          data: {
            userId: ownerId,
            eventType: ABN_OVERRIDE_EVENT,
            payload: {
              organizationId,
              workspaceId,
              abn: still.entity.abn,
              legalName: still.entity.legalName,
              reason: abnOverride.reason.trim(),
              operatorUserId: abnOverride.operatorUserId,
              grantedAt: (deps.now ?? new Date()).toISOString(),
            },
          },
        });
      }
      return { ok: true as const, entity: still.entity, result, basePlan };
    });
  }
}

async function organisationOwnerId(
  db: GrantDb,
  organizationId: string,
): Promise<string> {
  const org = await db.organization.findUnique({
    where: { id: organizationId },
    select: { ownerId: true },
  });
  if (!org) {
    throw new FoundingTrialGrantError(
      `No organisation with id ${organizationId}`,
    );
  }
  return org.ownerId;
}

/** The owner's oldest READY workspace: the one the grant writes to. */
async function ownerGrantWorkspace(
  db: GrantDb,
  ownerId: string,
): Promise<{ id: string } | null> {
  return db.workspace.findFirst({
    where: { ownerId, status: "READY" },
    orderBy: { createdAt: "asc" },
    select: { id: true },
  });
}

async function grantWorkspaceId(
  db: GrantDb,
  organizationId: string,
): Promise<string> {
  const org = await db.organization.findUnique({
    where: { id: organizationId },
    select: { ownerId: true },
  });
  if (!org) {
    throw new FoundingTrialGrantError(
      `No organisation with id ${organizationId}`,
    );
  }

  const workspace = await ownerGrantWorkspace(db, org.ownerId);
  if (!workspace) {
    throw new FoundingTrialGrantError(
      `Organisation ${organizationId} has no READY workspace`,
    );
  }
  return workspace.id;
}

export async function grantFoundingTrial(
  db: GrantDb,
  organizationId: string,
  opts: {
    apply: boolean;
    expectWorkspaceId?: string;
    /**
     * Subscriptions Stripe says have ended. An add-on the business once
     * paid for keeps its old subscription id, and stays switched on until the
     * cancellation notice lands; without this the grant would take it for a
     * paid one and leave it to close.
     */
    endedSubscriptionIds?: readonly string[];
  },
): Promise<FoundingTrialGrantResult> {
  const workspaceId = await grantWorkspaceId(db, organizationId);
  if (opts.expectWorkspaceId && workspaceId !== opts.expectWorkspaceId) {
    throw new FoundingTrialGrantError(
      `Organisation ${organizationId}'s workspace changed from ` +
        `${opts.expectWorkspaceId} to ${workspaceId} while Stripe was being ` +
        `checked. Nothing was written; run the grant again.`,
    );
  }

  const granted: AddonSku[] = [];
  const skippedPaid: AddonSku[] = [];

  const existing = await db.featureEntitlement.findMany({
    where: { workspaceId },
    select: {
      sku: true,
      stripeSubscriptionId: true,
    },
  });
  const ended = new Map(
    existing.flatMap((e) =>
      e.stripeSubscriptionId &&
      opts.endedSubscriptionIds?.includes(e.stripeSubscriptionId)
        ? [[e.sku, e.stripeSubscriptionId] as const]
        : [],
    ),
  );

  if (!opts.apply) {
    const paid = new Set(
      existing
        .filter((e) => e.stripeSubscriptionId && !ended.has(e.sku))
        .map((e) => e.sku),
    );
    for (const sku of Object.values(AddonSku)) {
      (paid.has(sku) ? skippedPaid : granted).push(sku);
    }
    return { workspaceId, granted, skippedPaid, applied: false };
  }

  for (const sku of Object.values(AddonSku)) {
    const data = {
      active: true,
      seats: sku === AddonSku.TECHNICIAN_SEATS ? FOUNDING_TRIAL_SEATS : null,
      stripePriceId: COMPLIMENTARY_PRICE_ID,
    };

    // Let go of a finished subscription first, unless the row changed since.
    const endedId = ended.get(sku);
    if (endedId) {
      await db.featureEntitlement.updateMany({
        where: { workspaceId, sku, stripeSubscriptionId: endedId },
        data: { stripeSubscriptionId: null },
      });
    }

    // Only a row with no Stripe subscription may be written.
    const updated = await db.featureEntitlement.updateMany({
      where: { workspaceId, sku, stripeSubscriptionId: null },
      data,
    });
    if (updated.count === 1) {
      granted.push(sku);
      continue;
    }

    // No writable row: create one, unless a row already exists — then a
    // Stripe subscription backs it (possibly written a moment ago) and it is
    // left alone. skipDuplicates is ON CONFLICT DO NOTHING, so a conflict
    // does not abort the surrounding transaction the way a failed create would.
    const created = await db.featureEntitlement.createMany({
      data: [{ workspaceId, sku, ...data }],
      skipDuplicates: true,
    });
    if (created.count === 1) {
      granted.push(sku);
    } else {
      skippedPaid.push(sku);
    }
  }

  return { workspaceId, granted, skippedPaid, applied: true };
}

/**
 * What a business holds now, read before any check that could stop a Preview,
 * so the page can tell "never granted" from "already granted" (29/11/2026: a
 * business granted on a founder override previewed as "Not granted" because
 * the ABR check stopped the dry run before it read anything). Read-only.
 */
export interface FoundingTrialCurrentState {
  /** The workspace the grant writes to; null when the owner has no READY one. */
  workspaceId: string | null;
  /** Add-ons switched on for that workspace. */
  activeAddons: AddonSku[];
  /** Of those, the ones a Founding Trial grant holds free (no Stripe subscription). */
  foundingTrialAddons: AddonSku[];
  /**
   * The owner was granted a Founding Trial and it has not ended. True with
   * nothing held free when the business pays for every add-on. The owner's
   * businesses share one workspace and base plan, so a grant to any counts.
   */
  onFoundingTrial: boolean;
  /** Of those, the ones a Stripe subscription pays for. */
  paidAddons: AddonSku[];
  /** The organisation owner's base plan, as the User row holds it. */
  owner: {
    subscriptionStatus: SubscriptionStatus | null;
    trialEndsAt: Date | null;
    /** Lifetime access also reads ACTIVE; the page must not call it paying. */
    lifetimeAccess: boolean;
  } | null;
  /**
   * The newest founder override for this business that no put-back undid.
   * Each put-back (ABN_OVERRIDE_REVERTED_EVENT) undoes the newest override
   * before it not already undone: one grant run writes its override and, if
   * it cannot stand, its put-back. So an earlier override that still stands
   * survives the put-back of a later repeat attempt.
   */
  founderOverride: { recordedAt: Date } | null;
}

/**
 * The override that still stands after pairing each put-back with the newest
 * override before it that is not yet undone; null when none stands. `events`
 * must be one business's events, oldest first.
 */
export function standingFounderOverride(
  events: ReadonlyArray<{ eventType: string; createdAt: Date }>,
): { recordedAt: Date } | null {
  const standing: Date[] = [];
  for (const e of events) {
    if (e.eventType === ABN_OVERRIDE_EVENT) standing.push(e.createdAt);
    else if (e.eventType === ABN_OVERRIDE_REVERTED_EVENT) standing.pop();
  }
  const last = standing.at(-1);
  return last ? { recordedAt: last } : null;
}

export async function foundingTrialCurrentState(
  db: GrantDb,
  organizationId: string,
): Promise<FoundingTrialCurrentState> {
  const org = await db.organization.findUnique({
    where: { id: organizationId },
    select: { ownerId: true },
  });
  if (!org) {
    throw new FoundingTrialGrantError(`No organisation with id ${organizationId}`);
  }
  const [workspace, owner, events, granted] = await Promise.all([
    ownerGrantWorkspace(db, org.ownerId),
    db.user.findUnique({
      where: { id: org.ownerId },
      select: { subscriptionStatus: true, trialEndsAt: true, lifetimeAccess: true },
    }),
    // Filtered to this business in the database, so the owner's other
    // businesses cannot crowd it out. One business has one event per grant
    // attempt, so the list is short and read whole.
    db.subscriptionEvent.findMany({
      where: {
        userId: org.ownerId,
        eventType: { in: [ABN_OVERRIDE_EVENT, ABN_OVERRIDE_REVERTED_EVENT] },
        payload: { path: ["organizationId"], equals: organizationId },
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { eventType: true, createdAt: true },
    }),
    db.subscriptionEvent.findFirst({
      where: { userId: org.ownerId, eventType: FOUNDING_TRIAL_GRANTED_EVENT },
      select: { id: true },
    }),
  ]);

  const rows = workspace
    ? await db.featureEntitlement.findMany({
        where: { workspaceId: workspace.id, active: true },
        select: { sku: true, stripePriceId: true, stripeSubscriptionId: true },
      })
    : [];
  const activeAddons = rows.map((r) => r.sku);
  const foundingTrialAddons = rows
    .filter((r) => isComplimentaryEntitlement(r) && !r.stripeSubscriptionId)
    .map((r) => r.sku);
  const paidAddons = rows.filter((r) => r.stripeSubscriptionId).map((r) => r.sku);

  const founderOverride = standingFounderOverride(events);

  return {
    workspaceId: workspace?.id ?? null,
    activeAddons,
    foundingTrialAddons,
    // A paying or lifetime owner keeps free add-ons with no trial to end.
    onFoundingTrial:
      (foundingTrialAddons.length > 0 || granted !== null) &&
      (owner?.subscriptionStatus === "TRIAL"
        ? !!owner.trialEndsAt && owner.trialEndsAt.getTime() > Date.now()
        : owner?.subscriptionStatus === "ACTIVE" && foundingTrialAddons.length > 0),
    paidAddons,
    owner: owner
      ? {
          subscriptionStatus: owner.subscriptionStatus,
          trialEndsAt: owner.trialEndsAt,
          lifetimeAccess: owner.lifetimeAccess === true,
        }
      : null,
    founderOverride,
  };
}
