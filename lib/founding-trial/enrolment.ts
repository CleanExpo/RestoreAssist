import { Prisma, type PrismaClient } from "@prisma/client";
import {
  COMPLIMENTARY_PRICE_ID,
  FOUNDING_TRIAL_ADDONS_GRANTED_EVENT,
  FOUNDING_TRIAL_GRANTED_EVENT,
} from "@/lib/billing/complimentary";
import {
  ownerHasFoundingTrial,
  type FoundingTrialBasePlanResult,
} from "@/lib/billing/founding-trial-grant";
import { endedSeatPriceId } from "@/lib/billing/technician-seats";
import { TECHNICIAN_SEATS_SKU } from "@/lib/billing/technician-seats-addon";
import { FOUNDING_TRIAL_DECISION_EVENT } from "@/lib/security-audit";
import { ASKED_BY, type AskedBy } from "./answers";
import { addressMark } from "./feedback-link";
import { finalWeekEnd } from "./policy";
import {
  type ClosedPrior,
  awaitingDecision,
  grantIsFor,
  lockBusiness,
  mayGiveExtraWeek,
  onTrial,
  saveEmailChoice,
  trialIsOver,
  trialRecords,
  wasOverWhenClosed,
} from "./records";

/** Putting a business on the programme, and the founder's decisions about it. */

// Not emailsStoppedAt: a new trial does not undo what the business asked for.
const clearedFlags = () => ({
  silenceResetAt: null,
  feedbackPausedAt: null,
  finalWeekUntil: null,
  readyToCloseAt: null,
  closedAt: null,
  closedPrior: Prisma.DbNull,
});

const otherBusinessesOfOwner = (organizationId: string) =>
  ({
    organizationId: { not: organizationId },
    organization: { owner: { ownedOrganizations: { some: { id: organizationId } } } },
  }) satisfies Prisma.FoundingTrialEnrolmentWhereInput;

/** The owner's choice about these emails moves with the trial. */
async function theirEmailChoice(tx: Prisma.TransactionClient, organizationId: string) {
  return tx.foundingTrialEnrolment.findFirst({
    where: { ...otherBusinessesOfOwner(organizationId), emailsStoppedAt: { not: null } },
    select: { emailsStoppedAt: true },
  });
}

/**
 * Called inside the grant's own transaction, so a business is on the programme
 * exactly when it holds the trial.
 */
export async function enrolWithGrant(
  tx: Prisma.TransactionClient,
  organizationId: string,
  basePlan: Pick<FoundingTrialBasePlanResult, "outcome">,
  now: Date,
): Promise<void> {
  if (basePlan.outcome !== "extended" && basePlan.outcome !== "kept_longer") return;
  const stopped = await theirEmailChoice(tx, organizationId);
  // The trial belongs to the owner, so only one of their businesses can be on the
  // programme: this one now, or closing either would end the trial of both.
  await tx.foundingTrialEnrolment.updateMany({
    where: { ...otherBusinessesOfOwner(organizationId), closedAt: null },
    data: { closedAt: now },
  });
  const existing = await tx.foundingTrialEnrolment.findUnique({
    where: { organizationId },
    select: { closedAt: true },
  });
  // The same trial granted again: leave its history running.
  if (existing && !existing.closedAt && basePlan.outcome === "kept_longer") return;
  await tx.foundingTrialEnrolment.upsert({
    where: { organizationId },
    create: { organizationId, startedAt: now, ...stopped },
    update: { startedAt: now, ...clearedFlags(), ...stopped },
    select: { id: true },
  });
}

export type FounderDecision =
  | "start"
  | "pause_feedback"
  | "resume_feedback"
  | "extra_week"
  /** They asked us to turn the emails they stopped back on. */
  | "emails_on"
  | "close"
  | "reopen";

export const FOUNDER_DECISIONS: readonly FounderDecision[] = [
  "start",
  "pause_feedback",
  "resume_feedback",
  "extra_week",
  "emails_on",
  "close",
  "reopen",
];

/** Exactly which close was made, so the email about it is never about another one. */
export interface ClosedTrial {
  ownerId: string;
  startedAt: Date;
  closedAt: Date;
  /** The owner's trial end as the close left it. */
  trialEndsAt: Date;
  reason: "silent" | "early" | "ended";
}

export type DecisionResult =
  | { ok: true; enrolmentId: string; closed?: ClosedTrial }
  | { ok: false; reason: string };

/** What the founder was looking at when they pressed a button. */
export interface StaffView {
  /** Close only: they were told the business has not had every reminder, and chose to go on. */
  early: boolean;
  /** Close only: the trial had already run out on their screen. */
  ended: boolean;
  /** Close only: when the trial ends, or ended, on their screen. */
  seenEndsAt: string | null;
  /** Close only: the latest feedback on their screen, null for none. */
  seenFeedbackAt: string | null;
  /** When the row on their screen last changed, so an old page cannot act on
   *  a trial that has since been reopened, granted again or moved along, or undo
   *  what the business has since asked for. */
  seenUpdatedAt: string;
  /** Close and emails on only: the address on their screen, which will be written to. */
  seenOwnerEmail: string | null;
}

/** Who pressed the button, kept with what they did. */
export interface DecidedBy {
  staffUserId: string;
  /** Emails on only: how the business asked for it. */
  askedBy?: AskedBy | null;
}

const refuse = (reason: string): DecisionResult => ({ ok: false, reason });

export async function applyFounderDecision(
  db: PrismaClient,
  organizationId: string,
  decision: FounderDecision,
  /** Read once the locks are held, so time spent waiting for them counts. */
  clock: Date | (() => Date) = () => new Date(),
  seen?: StaffView,
  by?: DecidedBy,
): Promise<DecisionResult> {
  let now: Date;
  return db.$transaction(async (tx) => {
    const result = await decide(tx);
    // In the same transaction: nothing is changed that is not on record.
    if (result.ok) {
      await tx.securityEvent.create({
        data: {
          eventType: FOUNDING_TRIAL_DECISION_EVENT,
          userId: by?.staffUserId ?? null,
          createdAt: now,
          details: JSON.stringify({
            organizationId,
            decision,
            // The address it was asked for, as a mark and not in full.
            ...(decision === "emails_on"
              ? { askedBy: by?.askedBy, sentTo: addressMark(seen?.seenOwnerEmail ?? "") }
              : {}),
            ...(decision === "close" ? { early: result.closed?.reason === "early", ended: result.closed?.reason === "ended" } : {}),
          }),
        },
        select: { id: true },
      });
    }
    return result;
  });

  async function decide(tx: Prisma.TransactionClient): Promise<DecisionResult> {
    /**
     * The owner's workspaces and those their grants named. Locked after the business
     * and the owner, in the order the grant takes them, so a grant to a workspace's
     * new owner is wholly before this or after it.
     */
    async function lockTrialWorkspaces(ownerId: string): Promise<string[]> {
      const rows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT w."id" FROM "Workspace" w
        WHERE w."ownerId" = ${ownerId} OR w."id" IN (
          SELECT e."payload"->>'workspaceId' FROM "SubscriptionEvent" e
          WHERE e."userId" = ${ownerId} AND e."eventType" = ${FOUNDING_TRIAL_GRANTED_EVENT}
        )
        ORDER BY w."id" FOR UPDATE OF w`);
      return rows.map((w) => w.id);
    }

    // One decision at a time per business, so two clicks cannot interleave.
    await lockBusiness(tx, organizationId);
    // The trial is the owner's, so they are locked too, before anything is read:
    // a grant to another of their businesses is wholly before this or after it.
    const locked = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT u."id" FROM "User" u JOIN "Organization" o ON o."ownerId" = u."id"
      WHERE o."id" = ${organizationId} FOR UPDATE OF u`);
    const workspaceIds = decision === "close" && locked[0] ? await lockTrialWorkspaces(locked[0].id) : [];
    now = typeof clock === "function" ? clock() : clock;
    const org = await tx.organization.findUnique({
      where: { id: organizationId },
      select: {
        ownerId: true,
        owner: {
          select: {
            email: true,
            subscriptionStatus: true,
            subscriptionId: true,
            lifetimeAccess: true,
            trialEndsAt: true,
            creditsRemaining: true,
          },
        },
        foundingTrial: {
          select: {
            id: true, startedAt: true, updatedAt: true, closedAt: true, closedPrior: true, feedbackPausedAt: true, emailsStoppedAt: true,
          },
        },
      },
    });
    if (!org) return refuse("That business no longer exists.");
    if (org.ownerId !== locked[0]?.id) return refuse("The account changed a moment ago. Refresh and try again.");
    const { owner, foundingTrial: enrolment } = org;

    /**
     * The add-ons this trial holds free. A workspace's belong to whoever was granted
     * them last, even if it has changed hands since. Grants from before that was
     * written down belong to whoever owns the workspace.
     */
    async function freeAddons() {
      if (workspaceIds.length === 0) return [];
      const granted = await tx.$queryRaw<Array<{ workspaceId: string; userId: string }>>(Prisma.sql`
        SELECT DISTINCT ON (e."payload"->>'workspaceId') e."payload"->>'workspaceId' AS "workspaceId", e."userId"
        FROM "SubscriptionEvent" e
        WHERE e."eventType" IN (${FOUNDING_TRIAL_GRANTED_EVENT}, ${FOUNDING_TRIAL_ADDONS_GRANTED_EVENT})
          AND e."payload"->>'workspaceId' IN (${Prisma.join(workspaceIds)})
        ORDER BY e."payload"->>'workspaceId', e."createdAt" DESC, e."id" DESC`);
      const grantedTo = new Map(granted.map((g) => [g.workspaceId, g.userId]));
      // Every one, with no limit: a close happens once, so none can be left for later.
      const rows = await tx.featureEntitlement.findMany({
        where: {
          workspaceId: { in: workspaceIds },
          stripePriceId: COMPLIMENTARY_PRICE_ID,
          stripeSubscriptionId: null,
        },
        select: { id: true, workspaceId: true, sku: true, active: true, workspace: { select: { ownerId: true } } },
      });
      return rows.filter((r) => (grantedTo.get(r.workspaceId) ?? r.workspace.ownerId) === org!.ownerId);
    }

    /** Two of an owner's businesses cannot both run the one trial. */
    async function openElsewhere(): Promise<boolean> {
      const open = await tx.foundingTrialEnrolment.count({
        where: { ...otherBusinessesOfOwner(organizationId), closedAt: null },
      });
      return open > 0;
    }

    if (decision === "start") {
      if (enrolment) return refuse("Emails and feedback have already started for this business.");
      if (!onTrial(owner, now) || !(await ownerHasFoundingTrial(tx, org.ownerId))) {
        return refuse("This business is not on a current Founding Trial.");
      }
      const elsewhere = await openElsewhere();
      const grant = await tx.subscriptionEvent.findFirst({
        where: { userId: org.ownerId, eventType: FOUNDING_TRIAL_GRANTED_EVENT },
        orderBy: { createdAt: "desc" },
        select: { payload: true },
      });
      if (elsewhere || !grantIsFor(grant?.payload, organizationId)) {
        return refuse("The trial is for another of this owner's businesses.");
      }
      const made = await tx.foundingTrialEnrolment.create({
        // From today, not the grant: silence before anyone asked is not silence.
        data: { organizationId, startedAt: now, ...(await theirEmailChoice(tx, organizationId)) },
        select: { id: true },
      });
      return { ok: true, enrolmentId: made.id };
    }

    if (!enrolment) return refuse("This business is not on the programme.");
    if (seen?.seenUpdatedAt !== enrolment.updatedAt.toISOString()) {
      return refuse("This trial has changed since you opened the page. Check it, then try again.");
    }
    const update = async (data: Prisma.FoundingTrialEnrolmentUpdateInput): Promise<DecisionResult> => {
      await tx.foundingTrialEnrolment.update({
        where: { id: enrolment.id },
        data,
        select: { id: true },
      });
      return { ok: true, enrolmentId: enrolment.id };
    };

    if (decision === "reopen") return reopen();
    if (enrolment.closedAt) return refuse("This trial is closed.");
    // Once the trial has run out there is only closing it, for its free add-ons.
    const over = trialIsOver(owner, now);
    if (!onTrial(owner, now) && !(decision === "close" && over)) {
      return refuse("This business is paying, or its trial has already ended. Nothing was changed.");
    }
    // A new address does not change the trial's row, so it is compared by itself.
    if ((decision === "emails_on" || decision === "close") && seen?.seenOwnerEmail !== owner.email) {
      return refuse("Their email address has changed since you opened the page. Check it, then try again.");
    }
    const [record] = await trialRecords(tx, { openOnly: true, organizationId, take: 1 });

    switch (decision) {
      case "pause_feedback":
        return update({ feedbackPausedAt: now });
      case "resume_feedback":
        if (!enrolment.feedbackPausedAt) return refuse("Feedback emails are not paused.");
        // The pause was ours, so its days do not count as their silence.
        return update({ feedbackPausedAt: null, silenceResetAt: now, finalWeekUntil: null, readyToCloseAt: null });
      case "extra_week":
        if (!record || !mayGiveExtraWeek(record, now)) {
          return refuse("This business is not waiting on an extra week.");
        }
        return update({ finalWeekUntil: finalWeekEnd(now), readyToCloseAt: null });
      case "emails_on":
        if (!enrolment.emailsStoppedAt) return refuse("Their emails are already on.");
        // Turning emails back on needs their say-so, and a record of it.
        if (!by?.staffUserId || !ASKED_BY.some((a) => a.value === by.askedBy)) {
          return refuse("Say how they asked for the emails again.");
        }
        await saveEmailChoice(tx, org.ownerId, true, now);
        return { ok: true, enrolmentId: enrolment.id };
      case "close":
        return close();
    }

    async function close(): Promise<DecisionResult> {
      const heard = record?.lastFeedbackAt?.toISOString() ?? null;
      if (heard !== (seen?.seenFeedbackAt ?? null)) {
        return refuse("This business has given feedback since you opened the page. Read it before you close the trial.");
      }
      const trialEnd = owner.trialEndsAt!;
      if (!!seen?.ended !== over || seen?.seenEndsAt !== trialEnd.toISOString()) {
        return refuse("This trial has ended or been extended since you opened the page. Check it, then try again.");
      }
      if (!over && !seen?.early && !(record && awaitingDecision(record, now))) {
        return refuse("This business has not had every reminder and the extra week. Check it again before you close the trial.");
      }
      const addons = await freeAddons();
      // Conditional on the row still being this unpaid trial, so a payment that
      // lands first wins and nothing is closed.
      const ended = await tx.user.updateMany({
        where: {
          id: org!.ownerId,
          subscriptionStatus: owner.subscriptionStatus,
          // None, as checked above. An old row may hold it as empty text.
          subscriptionId: owner.subscriptionId,
          OR: [{ lifetimeAccess: null }, { lifetimeAccess: false }],
          trialEndsAt: owner.trialEndsAt,
          creditsRemaining: owner.creditsRemaining,
        },
        data: {
          subscriptionStatus: "EXPIRED",
          // A trial that ran out keeps the end it had, so there is nothing to reopen.
          ...(over ? {} : { trialEndsAt: now }),
          // Once EXPIRED, the trial's credits are gone and any left came later.
          ...(owner.subscriptionStatus === "TRIAL" ? { creditsRemaining: 0 } : {}),
        },
      });
      if (ended.count !== 1) return refuse("The account changed a moment ago. Refresh and try again.");
      // The free marker goes too, or the add-on shop would refuse to sell these
      // to them later as "included in your Founding Trial".
      await tx.featureEntitlement.updateMany({
        where: { id: { in: addons.map((a) => a.id) }, stripeSubscriptionId: null },
        data: { active: false, stripePriceId: null },
      });
      for (const { id, sku, workspace } of addons) {
        if (sku !== TECHNICIAN_SEATS_SKU) continue;
        await tx.featureEntitlement.updateMany({
          where: { id, stripeSubscriptionId: null },
          data: { stripePriceId: await endedSeatPriceId(tx, workspace.ownerId) },
        });
      }
      const prior: ClosedPrior = {
        ownerId: org!.ownerId,
        trialEndsAt: trialEnd.toISOString(),
        creditsRemaining: owner.creditsRemaining,
        addons: addons.filter((a) => a.active).map(({ workspaceId, sku }) => ({ workspaceId, sku })),
      };
      await update({ closedAt: now, closedPrior: prior as unknown as Prisma.InputJsonValue });
      return {
        ok: true,
        enrolmentId: enrolment!.id,
        closed: {
          ownerId: org!.ownerId,
          startedAt: enrolment!.startedAt,
          closedAt: now,
          trialEndsAt: over ? trialEnd : now,
          reason: over ? "ended" : seen?.early ? "early" : "silent",
        },
      };
    }

    async function reopen(): Promise<DecisionResult> {
      const prior = enrolment!.closedPrior as unknown as ClosedPrior | null;
      if (!enrolment!.closedAt || !prior) return refuse("This trial cannot be reopened.");
      if (wasOverWhenClosed(enrolment!)) {
        return refuse("This trial had already ended when it was closed. Grant a new trial instead.");
      }
      if (prior.ownerId !== org!.ownerId) {
        return refuse("This business has a new owner since the trial was closed. Grant a new trial instead.");
      }
      if (await openElsewhere()) {
        return refuse("The trial is running for another of this owner's businesses.");
      }
      // The days it was closed are given back.
      const closedFor = now.getTime() - enrolment!.closedAt.getTime();
      const trialEndsAt = new Date(new Date(prior.trialEndsAt).getTime() + closedFor);
      const back = await tx.user.updateMany({
        where: {
          id: org!.ownerId,
          subscriptionStatus: "EXPIRED",
          subscriptionId: org!.owner.subscriptionId || null,
          // Still exactly as the close left it, see canReopen.
          trialEndsAt: enrolment!.closedAt,
          OR: [{ lifetimeAccess: null }, { lifetimeAccess: false }],
        },
        data: { subscriptionStatus: "TRIAL", trialEndsAt,
          // Added, so credits given back while it was closed are kept.
          creditsRemaining: prior.creditsRemaining === null ? null : { increment: prior.creditsRemaining },
        },
      });
      if (back.count !== 1) return refuse("This business has since subscribed, changed plan or had another trial.");
      for (const { workspaceId, sku } of prior.addons) {
        await tx.featureEntitlement.updateMany({
          // Not to someone who has taken over the workspace since.
          where: {
            workspaceId,
            sku,
            stripeSubscriptionId: null,
            active: false,
            workspace: { ownerId: prior.ownerId },
          },
          data: { active: true, stripePriceId: COMPLIMENTARY_PRICE_ID },
        });
      }
      return update({
        closedAt: null,
        closedPrior: Prisma.DbNull,
        silenceResetAt: now,
        finalWeekUntil: null,
        readyToCloseAt: null,
      });
    }
  }
}
