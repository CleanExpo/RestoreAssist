/**
 * Trial full plan — founder ruling, Phill McGurk, 30/11/2026: "Free full open
 * plan for all Business Trialing is required". Every business on a current free
 * trial, existing and new, has the full plan until its trial ends: every add-on,
 * unlimited technician seats, external integrations, and no refusal for running
 * out of report credits. Recorded as D-030 in
 * docs/architecture/RESTOREASSIST-DECISIONS.md; supersedes, for the length of
 * a trial, the rulings that kept packs off the trial and D-029 (one free
 * technician seat for 15 days).
 *
 * The client runs the system on its own AI keys. Report credits still count
 * down, and they still decide whether the platform-key fallback for a trial may
 * run (lib/ai/platform-trial-credential.ts, isFundedTrialAccount): at zero
 * credits that fallback stops, so lifting the credit refusal never moves AI
 * spend onto RestoreAssist's own key.
 *
 * Read-time only. Nothing is written for the trial: when the trial ends (or the
 * owner pays and the status leaves TRIAL) every surface falls back to what the
 * business actually holds, with no rows to clean up.
 *
 * This module is the ONE owner of the rule. The add-on gate
 * (lib/entitlements/require-addon.ts), the add-on catalogue verdicts
 * (lib/billing/addon-access.ts via app/api/addons/catalog), technician seats
 * (lib/billing/technician-seats.ts), the integrations guard
 * (lib/integrations/subscription-guard.ts) and the report-credit refusals call
 * it. Do not re-derive "is this business on its trial?" anywhere else.
 *
 * The plan that counts is the BUSINESS OWNER's (the organisation owner's User
 * row), never the caller's: an invited technician has subscriptionStatus null
 * by design and uses the owner's plan.
 *
 * ownerHasPaidHistory (below) is the one owner of "has this business ever
 * paid?", which narrows the refusal of background dispatch and of the
 * user-triggered invoice and NIR syncs to businesses that never paid.
 */

import type { Prisma, PrismaClient } from "@prisma/client";
import { prisma as defaultPrisma } from "@/lib/prisma";
import { isCurrentTrial } from "@/lib/billing/trial-expired-pay-route";

type Db = PrismaClient | Prisma.TransactionClient;

export interface TrialPlanOwner {
  subscriptionStatus: string | null | undefined;
  trialEndsAt: Date | string | null | undefined;
}

/**
 * Pure rule: the owner's plan is a TRIAL whose end date has not passed.
 * Fails closed on a missing or unparseable end date (isCurrentTrial), so an
 * EXPIRED, CANCELED, PAST_DUE, ACTIVE or dateless account never qualifies.
 * ACTIVE and lifetime accounts are judged by what they hold, as before.
 */
export function hasTrialFullPlan(
  owner: TrialPlanOwner | null | undefined,
  now: number = Date.now(),
): boolean {
  if (!owner) return false;
  return isCurrentTrial(owner.subscriptionStatus, owner.trialEndsAt, now);
}

export interface PaidHistoryOwner {
  lifetimeAccess: boolean | null | undefined;
  subscriptionId: string | null | undefined;
  subscriptionStatus: string | null | undefined;
}

/** Plan states only a payment (or an admin grant) ever writes. */
const PAID_STATUSES: readonly string[] = ["ACTIVE", "PAST_DUE", "CANCELED"];

/**
 * The business has paid: it holds lifetime access, a Stripe subscription, or
 * a plan state only payment paths write.
 *
 * - subscriptionId is written only by Stripe checkout and subscription
 *   activation, kept on cancellation, and never written for a trial or a
 *   Founding Trial (lib/billing/founding-trial-grant.ts treats it as paying).
 * - ACTIVE is written only by payment paths (a paid one-time purchase in
 *   fulfill-one-time.ts carries no subscriptionId; verify-subscription,
 *   check-active-subscription, reconcile-stripe) and by admin scripts
 *   (create-system-user, upgrade-*). PAST_DUE and CANCELED follow an ACTIVE.
 *
 * So a business that never paid is TRIAL or EXPIRED (or has no plan), with no
 * subscriptionId and no lifetime access. The trial full plan lets those
 * businesses use integrations; only they are refused background dispatch and
 * the user-triggered syncs once their trial ends (D-030). A business with
 * paid history keeps the behaviour it had before RA-8728.
 */
export function ownerHasPaidHistory(
  owner: PaidHistoryOwner | null | undefined,
): boolean {
  if (!owner) return false;
  return (
    owner.lifetimeAccess === true ||
    !!owner.subscriptionId ||
    PAID_STATUSES.includes(owner.subscriptionStatus ?? "")
  );
}

/** The business owner (by User id) is on a current trial. */
export async function ownerHasTrialFullPlan(
  ownerId: string,
  db: Db = defaultPrisma,
): Promise<boolean> {
  const owner = await db.user.findUnique({
    where: { id: ownerId },
    select: { subscriptionStatus: true, trialEndsAt: true },
  });
  return hasTrialFullPlan(owner);
}

/**
 * The owner of this workspace is on a current trial. Add-ons belong to the
 * owner's workspace, so the workspace's persisted owner is the one judged.
 */
export async function workspaceHasTrialFullPlan(
  workspaceId: string,
  db: Db = defaultPrisma,
): Promise<boolean> {
  const workspace = await db.workspace.findUnique({
    where: { id: workspaceId },
    select: {
      status: true,
      owner: { select: { subscriptionStatus: true, trialEndsAt: true } },
    },
  });
  if (!workspace || workspace.status !== "READY") return false;
  return hasTrialFullPlan(workspace.owner);
}
