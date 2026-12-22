import { AddonSku, Prisma, type PrismaClient } from "@prisma/client";
import { COMPLIMENTARY_PRICE_ID } from "@/lib/billing/complimentary";
import type { FoundingTrialBasePlanResult } from "@/lib/billing/founding-trial-grant";
import { finalWeekEnd } from "./policy";
import { onTrial } from "./records";

/** Putting a business on the programme, and the founder's decisions about it. */

const clearedFlags = () => ({
  silenceResetAt: null,
  feedbackPausedAt: null,
  finalWeekUntil: null,
  readyToCloseAt: null,
  closedAt: null,
  closedPrior: Prisma.DbNull,
});

/**
 * Called inside the grant's transaction, so a business is on the programme
 * exactly when it holds the trial. Returns how to undo it if the grant is put
 * back, or null when nothing was written.
 */
export async function enrolWithGrant(
  tx: Prisma.TransactionClient,
  organizationId: string,
  basePlan: Pick<FoundingTrialBasePlanResult, "outcome">,
  now: Date,
): Promise<Prisma.FoundingTrialEnrolmentUncheckedCreateInput | "created" | null> {
  if (basePlan.outcome !== "extended" && basePlan.outcome !== "kept_longer") return null;
  const existing = await tx.foundingTrialEnrolment.findUnique({
    where: { organizationId },
    select: {
      id: true,
      organizationId: true,
      startedAt: true,
      silenceResetAt: true,
      feedbackPausedAt: true,
      finalWeekUntil: true,
      readyToCloseAt: true,
      closedAt: true,
      closedPrior: true,
    },
  });
  if (!existing) {
    await tx.foundingTrialEnrolment.create({
      data: { organizationId, startedAt: now },
      select: { id: true },
    });
    return "created";
  }
  // The same trial granted again: leave its history running.
  if (basePlan.outcome === "kept_longer" && !existing.closedAt) return null;
  await tx.foundingTrialEnrolment.update({
    where: { organizationId },
    data: { startedAt: now, ...clearedFlags() },
    select: { id: true },
  });
  return {
    ...existing,
    closedPrior: (existing.closedPrior as Prisma.InputJsonValue | null) ?? Prisma.DbNull,
  };
}

export async function undoEnrolment(
  tx: Prisma.TransactionClient,
  organizationId: string,
  prior: Awaited<ReturnType<typeof enrolWithGrant>>,
): Promise<void> {
  if (prior === null) return;
  if (prior === "created") {
    await tx.foundingTrialEnrolment.deleteMany({ where: { organizationId } });
    return;
  }
  await tx.foundingTrialEnrolment.update({
    where: { organizationId },
    data: prior,
    select: { id: true },
  });
}

export type FounderDecision =
  | "start"
  | "pause_feedback"
  | "resume_feedback"
  | "extra_week"
  | "close"
  | "reopen";

export const FOUNDER_DECISIONS: readonly FounderDecision[] = [
  "start",
  "pause_feedback",
  "resume_feedback",
  "extra_week",
  "close",
  "reopen",
];

export type DecisionResult = { ok: true; enrolmentId: string } | { ok: false; reason: string };

interface ClosedPrior {
  trialEndsAt: string;
  creditsRemaining: number | null;
  addons: Array<{ workspaceId: string; sku: AddonSku }>;
}

const refuse = (reason: string): DecisionResult => ({ ok: false, reason });

export async function applyFounderDecision(
  db: PrismaClient,
  organizationId: string,
  decision: FounderDecision,
  now: Date = new Date(),
): Promise<DecisionResult> {
  return db.$transaction(async (tx) => {
    // One decision at a time per business, so two clicks cannot interleave.
    await tx.$queryRaw(
      Prisma.sql`SELECT "id" FROM "Organization" WHERE "id" = ${organizationId} FOR UPDATE`,
    );
    const org = await tx.organization.findUnique({
      where: { id: organizationId },
      select: {
        ownerId: true,
        owner: {
          select: {
            subscriptionStatus: true,
            subscriptionId: true,
            lifetimeAccess: true,
            trialEndsAt: true,
            creditsRemaining: true,
          },
        },
        foundingTrial: {
          select: { id: true, closedAt: true, closedPrior: true, finalWeekUntil: true, readyToCloseAt: true },
        },
      },
    });
    if (!org) return refuse("That business no longer exists.");
    const { owner, foundingTrial: enrolment } = org;
    const complimentary = {
      workspace: { ownerId: org.ownerId },
      stripePriceId: COMPLIMENTARY_PRICE_ID,
      stripeSubscriptionId: null,
    } satisfies Prisma.FeatureEntitlementWhereInput;

    if (decision === "start") {
      if (enrolment) return refuse("Emails and feedback have already started for this business.");
      const held = await tx.featureEntitlement.count({ where: { ...complimentary, active: true } });
      if (!held || !onTrial(owner, now)) {
        return refuse("This business is not on a current Founding Trial.");
      }
      const made = await tx.foundingTrialEnrolment.create({
        // From today, not the grant: silence before anyone asked is not silence.
        data: { organizationId, startedAt: now },
        select: { id: true },
      });
      return { ok: true, enrolmentId: made.id };
    }

    if (!enrolment) return refuse("This business is not on the programme.");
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

    switch (decision) {
      case "pause_feedback":
        return update({ feedbackPausedAt: now });
      case "resume_feedback":
        // The pause was ours, so its days do not count as their silence.
        return update({ feedbackPausedAt: null, silenceResetAt: now, finalWeekUntil: null, readyToCloseAt: null });
      case "extra_week":
        if (!enrolment.readyToCloseAt && !enrolment.finalWeekUntil) {
          return refuse("This business is not waiting on an extra week.");
        }
        return update({ finalWeekUntil: finalWeekEnd(now), readyToCloseAt: null });
      case "close":
        return close();
    }

    async function close(): Promise<DecisionResult> {
      if (!onTrial(owner, now)) {
        return refuse("This business is paying, or its trial has already ended. Nothing was changed.");
      }
      const addons = await tx.featureEntitlement.findMany({
        where: { ...complimentary, active: true },
        select: { id: true, workspaceId: true, sku: true },
        take: 200,
      });
      // Conditional on the row still being this unpaid trial, so a payment that
      // lands first wins and nothing is closed.
      const ended = await tx.user.updateMany({
        where: {
          id: org!.ownerId,
          subscriptionStatus: "TRIAL",
          subscriptionId: null,
          trialEndsAt: owner.trialEndsAt,
          creditsRemaining: owner.creditsRemaining,
        },
        data: { subscriptionStatus: "EXPIRED", trialEndsAt: now, creditsRemaining: 0 },
      });
      if (ended.count !== 1) return refuse("The account changed a moment ago. Refresh and try again.");
      // The free marker goes too, or the add-on shop would refuse to sell these
      // to them later as "included in your Founding Trial".
      await tx.featureEntitlement.updateMany({
        where: { id: { in: addons.map((a) => a.id) }, stripeSubscriptionId: null },
        data: { active: false, stripePriceId: null },
      });
      const prior: ClosedPrior = {
        trialEndsAt: owner.trialEndsAt!.toISOString(),
        creditsRemaining: owner.creditsRemaining,
        addons: addons.map(({ workspaceId, sku }) => ({ workspaceId, sku })),
      };
      return update({ closedAt: now, closedPrior: prior as unknown as Prisma.InputJsonValue });
    }

    async function reopen(): Promise<DecisionResult> {
      const prior = enrolment!.closedPrior as unknown as ClosedPrior | null;
      if (!enrolment!.closedAt || !prior) return refuse("This trial is not closed.");
      // The days it was closed are given back.
      const closedFor = now.getTime() - enrolment!.closedAt.getTime();
      const trialEndsAt = new Date(new Date(prior.trialEndsAt).getTime() + closedFor);
      const back = await tx.user.updateMany({
        where: { id: org!.ownerId, subscriptionStatus: "EXPIRED", subscriptionId: null },
        data: { subscriptionStatus: "TRIAL", trialEndsAt, creditsRemaining: prior.creditsRemaining },
      });
      if (back.count !== 1) return refuse("This business has since subscribed or changed plan.");
      for (const { workspaceId, sku } of prior.addons) {
        await tx.featureEntitlement.updateMany({
          where: { workspaceId, sku, stripeSubscriptionId: null, active: false },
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
  });
}
