/**
 * Subscription Guard for External Integrations
 * Requires an active paid subscription, persisted lifetime access, a current
 * trial (trial full plan, founder ruling 30/11/2026: every integration while
 * the trial runs), or a current Founding Trial grant for the selected
 * bookkeeping provider.
 */

import { prisma } from "@/lib/prisma";
import { COMPLIMENTARY_PRICE_ID } from "@/lib/billing/founding-trial-grant";
import { BOOKKEEPING_SKU, isBookkeepingProvider } from "@/lib/billing/bookkeeping-addon";
import { getReadyWorkspaceOwnedBy } from "@/lib/entitlements/require-addon";
import { hasTrialFullPlan, ownerHasPaidHistory } from "@/lib/billing/trial-full-plan";
import { isIntegrationDevMode } from "./dev-mode";
import { getLicenceStatus, isLicenceEnforcedNow } from "@/lib/licence/licence";

/**
 * Self-hosted copy (founder ruling 17/12/2026): base integration access is the
 * signed licence, valid or in grace. Subscription fields, the trial and the
 * Founding Trial grant are not read: on a client's own server they are editable
 * by the client. Per-add-on gates (bookkeeping, Service CRM) stay separate and
 * read the licence's add-ons themselves.
 */
function licenceIntegrationAccess(userId: string, access: IntegrationAccessKind): SubscriptionCheckResult {
  const status = getLicenceStatus();
  if (status.writable || access === "saved_records") {
    return {
      isAllowed: true,
      userId,
      subscriptionStatus: "LICENCE",
      subscriptionPlan: status.licence?.plan ?? null,
    };
  }
  return {
    isAllowed: false,
    userId,
    subscriptionStatus: null,
    subscriptionPlan: status.licence?.plan ?? null,
    error: status.message,
  };
}

/**
 * RA-7893: whose plan counts for this user's integrations. The business
 * owner's: an invited MANAGER/USER carries subscriptionStatus null by design.
 * A user with no organisation (including one removed from it) is judged on
 * their own row. The one owner of this resolution for the integrations guard
 * and the background dispatch checks.
 */
export function businessOwnerIdOf(user: {
  id: string;
  role: string | null;
  organization: { ownerId: string } | null;
}): string {
  return user.role === "ADMIN" ? user.id : user.organization?.ownerId ?? user.id;
}

/**
 * The business this user belongs to has paid (ownerHasPaidHistory, judged on
 * the owner businessOwnerIdOf names). A missing user or owner row is false. A
 * failed read throws, so a caller never mistakes it for "never paid".
 * Always false on a client's own server: the licence is the plan there, and
 * billing columns copied from the shared deployment pay for nothing.
 */
export async function businessOwnerHasPaidHistory(userId: string): Promise<boolean> {
  if (isLicenceEnforcedNow()) return false;
  const select = {
    id: true,
    role: true,
    organization: { select: { ownerId: true } },
    lifetimeAccess: true,
    subscriptionId: true,
    subscriptionStatus: true,
  } as const;
  const user = await prisma.user.findUnique({ where: { id: userId }, select });
  if (!user) return false;
  const ownerId = businessOwnerIdOf(user);
  const owner =
    ownerId === user.id
      ? user
      : await prisma.user.findUnique({ where: { id: ownerId }, select });
  return ownerHasPaidHistory(owner);
}

/**
 * What the check guards. The two differ only on a client's own server:
 *   new_work       connect, sync, import or send: needs a licence in force
 *   saved_records  list what a connection already brought in: always open
 */
export type IntegrationAccessKind = "new_work" | "saved_records";

export interface SubscriptionCheckResult {
  isAllowed: boolean;
  userId: string;
  subscriptionStatus: string | null;
  subscriptionPlan: string | null;
  /** Exact READY workspace that justified a complimentary trial allowance. */
  foundingTrialWorkspaceId?: string;
  error?: string;
}

/**
 * Check persisted paid or lifetime base access. A Founding Trial can use a
 * bookkeeping provider only while its own complimentary grant and trial are
 * both current; the add-on gate remains separate.
 * Required for accessing external integrations (Xero, QuickBooks, etc.)
 *
 * @param userId - The authenticated user ID to check
 * @param provider - Provider being accessed; omitted calls cannot use the
 *   Founding Trial exception.
 * @param access - What the check guards; the stricter new_work unless said.
 * @returns SubscriptionCheckResult with access decision and details
 */
export async function checkIntegrationAccess(
  userId: string,
  provider?: string,
  access: IntegrationAccessKind = "new_work",
): Promise<SubscriptionCheckResult> {
  if (isLicenceEnforcedNow()) {
    const exists = await prisma.user.findUnique({
      where: { id: userId },
      select: { id: true },
    });
    if (!exists) {
      return {
        isAllowed: false,
        userId,
        subscriptionStatus: null,
        subscriptionPlan: null,
        error: "User not found",
      };
    }
    return licenceIntegrationAccess(userId, access);
  }

  // Bypass subscription check in development mode
  if (isIntegrationDevMode()) {
    return {
      isAllowed: true,
      userId,
      subscriptionStatus: "DEV_MODE",
      subscriptionPlan: "development",
    };
  }

  const select = {
    id: true,
    role: true,
    organization: { select: { ownerId: true } },
    subscriptionStatus: true,
    subscriptionPlan: true,
    subscriptionEndsAt: true,
    trialEndsAt: true,
    lifetimeAccess: true,
  } as const;
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select,
  });

  if (!user) {
    return {
      isAllowed: false,
      userId,
      subscriptionStatus: null,
      subscriptionPlan: null,
      error: "User not found",
    };
  }

  // RA-7893: the plan that counts is the business owner's (businessOwnerIdOf).
  // A missing owner row fails closed.
  const ownerId = businessOwnerIdOf(user);
  const owner = ownerId === user.id ? user : await prisma.user.findUnique({ where: { id: ownerId }, select });
  if (!owner) {
    return {
      isAllowed: false,
      userId,
      subscriptionStatus: null,
      subscriptionPlan: null,
      error:
        "Active subscription required. Upgrade to access external integrations.",
    };
  }
  const hasLifetimeAccess = owner.lifetimeAccess === true;
  const isExpired =
    owner.subscriptionEndsAt && new Date(owner.subscriptionEndsAt) < new Date();
  const hasPaidAccess = owner.subscriptionStatus === "ACTIVE" && !isExpired;

  let hasCurrentFoundingTrial = false;
  let foundingTrialWorkspaceId: string | undefined;
  if (!hasLifetimeAccess && !hasPaidAccess && isBookkeepingProvider(provider?.toUpperCase() ?? "")) {
    // The grant must sit on the READY workspace the organisation's owner OWNS
    // (invite acceptance never creates a WorkspaceMember row, so membership
    // cannot be required). Its persisted owner must be this owner.
    // One definition of a current trial (fails closed on a missing date):
    // hasTrialFullPlan, the one owner of the trial rule.
    if (hasTrialFullPlan(owner)) {
      const workspace = await getReadyWorkspaceOwnedBy(ownerId);
      if (workspace) {
        const grant = await prisma.featureEntitlement.findUnique({
          where: { workspaceId_sku: { workspaceId: workspace.id, sku: BOOKKEEPING_SKU } },
          select: {
            active: true, stripePriceId: true,
            workspace: { select: { ownerId: true, status: true } },
          },
        });
        hasCurrentFoundingTrial = grant?.active === true &&
          grant.stripePriceId === COMPLIMENTARY_PRICE_ID &&
          grant.workspace?.ownerId === ownerId && grant.workspace?.status === "READY";
        if (hasCurrentFoundingTrial) foundingTrialWorkspaceId = workspace.id;
      }
    }
  }

  // Trial full plan: a current trial uses every integration. Its connections
  // stay unbound, as a paid business's do; only a Founding Trial grant binds
  // them to its workspace (above).
  const hasTrialPlan =
    !hasLifetimeAccess && !hasPaidAccess && hasTrialFullPlan(owner);

  const isAllowed =
    hasLifetimeAccess || hasPaidAccess || hasCurrentFoundingTrial || hasTrialPlan;

  if (isExpired && !hasLifetimeAccess && !hasCurrentFoundingTrial && !hasTrialPlan) {
    return {
      isAllowed: false,
      userId,
      subscriptionStatus: owner.subscriptionStatus,
      subscriptionPlan: owner.subscriptionPlan,
      error: "Subscription has expired. Please renew to access integrations.",
    };
  }

  if (!isAllowed) {
    return {
      isAllowed: false,
      userId,
      subscriptionStatus: owner.subscriptionStatus,
      subscriptionPlan: owner.subscriptionPlan,
      error:
        "Active subscription required. Upgrade to access external integrations.",
    };
  }

  return {
    isAllowed: true,
    userId,
    subscriptionStatus:
      hasCurrentFoundingTrial || hasTrialPlan ? "TRIAL" : owner.subscriptionStatus,
    subscriptionPlan: owner.subscriptionPlan,
    foundingTrialWorkspaceId,
  };
}

/** Why a queued item was closed: its connection's owner has no access now. */
export const OWNER_NO_INTEGRATION_ACCESS_MESSAGE =
  "Integration owner has no integration access; not processed";

/**
 * The exact Integration row an external call will use: id, userId, provider
 * and workspaceId are read from that row, never supplied by a caller.
 */
export interface DispatchableIntegration {
  id: string;
  userId: string;
  provider: string;
  workspaceId: string | null;
}

/** The answer to "may this connection do external work now?". */
export type IntegrationWorkDecision =
  | { allowed: true }
  | { allowed: false; access: SubscriptionCheckResult };

/**
 * The one rule (trial full plan, D-030) for external work on a connection
 * outside the connect flow: background dispatch (through
 * ownerMayDispatchIntegrationWork) and the user-triggered invoice and NIR
 * syncs. A business with paid history (businessOwnerHasPaidHistory) is
 * allowed with no further check, exactly as before RA-8728, so a PAST_DUE
 * business in card retries, a CANCELED one, or an ACTIVE one whose renewal
 * never moved subscriptionEndsAt keeps its work. For a business that never
 * paid, the answer is checkIntegrationAccess (never re-derived), and a
 * Founding Trial allowance covers only the connection in its bound workspace.
 * A refusal carries the access result so an interactive caller can answer
 * with createSubscriptionRequiredResponse. A failed read throws.
 *
 * The decision takes the exact Integration row the external call will use
 * (its own id, userId, provider and workspaceId, never ids a caller
 * supplies). Every path to the external call goes through it, and no second
 * lookup of the connection may happen between this decision and the call:
 * the caller selects once, decides on that row and calls out with that row.
 */
export async function decideIntegrationWork(
  integration: DispatchableIntegration,
): Promise<IntegrationWorkDecision> {
  // Self-hosted: the licence decides; paid history on the shared billing record
  // does not apply to a client's own server.
  if (isLicenceEnforcedNow()) {
    const access = await checkIntegrationAccess(integration.userId, integration.provider);
    return access.isAllowed ? { allowed: true } : { allowed: false, access };
  }
  if (await businessOwnerHasPaidHistory(integration.userId)) {
    return { allowed: true };
  }
  const access = await checkIntegrationAccess(
    integration.userId,
    integration.provider,
  );
  const bound =
    !access.foundingTrialWorkspaceId ||
    access.foundingTrialWorkspaceId === integration.workspaceId;
  return access.isAllowed && bound ? { allowed: true } : { allowed: false, access };
}

/**
 * Background dispatch check (trial full plan, D-030). A connection made while
 * its owner had access (a current trial or a Founding Trial) stays CONNECTED
 * when that access ends, because the trial full plan is read-time and nothing
 * is written for it. Every cron, webhook drain and queue consumer therefore
 * asks this before doing external work for an Integration row.
 *
 * The answer is decideIntegrationWork: refused only for a business that has
 * never paid and whose trial or Founding Trial access has ended. Interactive
 * connect and the other interactive gates still refuse unpaid plans through
 * checkIntegrationAccess.
 *
 * It takes the exact row the external call will use, and the caller calls
 * out with that same row, with no second lookup in between (see
 * decideIntegrationWork).
 *
 * A refusal never deletes the row or changes its status; the caller skips the
 * work (queued items are closed SKIPPED and are not replayed later). Only a
 * definite refusal returns false: a check that cannot answer (a failed read)
 * throws, so the caller's error path runs and nothing is mistaken for "no
 * access" and dropped. Only the integration id is logged.
 */
export async function ownerMayDispatchIntegrationWork(
  integration: DispatchableIntegration,
  dispatcher: string,
): Promise<boolean> {
  if ((await decideIntegrationWork(integration)).allowed) return true;
  console.warn(
    `[${dispatcher}] Skipped integration ${integration.id}: its owner has no integration access`,
  );
  return false;
}

/**
 * Helper to create a standardized 403 response for subscription-gated features
 */
export function createSubscriptionRequiredResponse(
  checkResult: SubscriptionCheckResult,
) {
  return {
    error: checkResult.error || "Subscription required",
    upgradeRequired: true,
    currentStatus: checkResult.subscriptionStatus,
    message:
      "External integrations are available for paid subscribers. Please upgrade your plan to connect to Xero or Ascora.",
  };
}
