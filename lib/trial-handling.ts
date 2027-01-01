import { prisma } from "@/lib/prisma";
import { TRIAL_DAYS, T_MINUS_BANNER_DAYS } from "@/lib/billing/constants";
import { effectivePlan } from "@/lib/billing/effective-plan";
import { isLicenceEnforcedNow } from "@/lib/licence/licence";
import { END_NOTICE_DAYS } from "@/lib/founding-trial/policy";
import { ownersInProgramme } from "@/lib/founding-trial/records";

export interface TrialStatus {
  isTrialActive: boolean;
  daysRemaining: number;
  trialEndsAt: Date | null;
  hasTrialExpired: boolean;
  creditsRemaining: number;
  /** True when on TRIAL and the end is close: T_MINUS_BANNER_DAYS, or from the 15-day email for a Founding Trial. Drives <TrialCountdownBanner>. */
  showCountdownBanner: boolean;
  /** Kept for callers; always false after RA-7439 (dashboard stays open). */
  showHardWall: boolean;
  /** Mirror of User.lifetimeAccess so callers can render lifetime-specific UI without a second query. */
  lifetimeAccess: boolean | null;
}

/**
 * Get the trial status for a user
 */
export async function getTrialStatus(
  userId: string,
): Promise<TrialStatus | null> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      subscriptionStatus: true,
      trialEndsAt: true,
      creditsRemaining: true,
      lifetimeAccess: true,
    },
  });

  if (!user) {
    return null;
  }

  // A client's own server has a licence, never a trial.
  if (isLicenceEnforcedNow()) {
    return {
      isTrialActive: false,
      daysRemaining: 0,
      trialEndsAt: null,
      hasTrialExpired: false,
      creditsRemaining: effectivePlan(user).creditsRemaining ?? 0,
      showCountdownBanner: false,
      showHardWall: false,
      lifetimeAccess: user.lifetimeAccess,
    };
  }

  // Not on trial. EXPIRED is the post-sweep state of an ended trial
  // (checkAndUpdateTrialStatus / handleExpiredTrials) — treat it as
  // the same ended-trial signal so the RA-7462 banner still shows.
  if (user.subscriptionStatus !== "TRIAL") {
    const hasTrialExpired = user.subscriptionStatus === "EXPIRED";
    return {
      isTrialActive: false,
      daysRemaining: 0,
      trialEndsAt: user.trialEndsAt ? new Date(user.trialEndsAt) : null,
      hasTrialExpired,
      creditsRemaining: user.creditsRemaining || 0,
      showCountdownBanner: false,
      // RA-7439: expired trial is a soft gate. CANCELED / PAST_DUE lock
      // out in proxy.ts, not via this flag.
      showHardWall: false,
      lifetimeAccess: user.lifetimeAccess,
    };
  }

  const now = new Date();
  const trialEndsAt = user.trialEndsAt ? new Date(user.trialEndsAt) : null;

  if (!trialEndsAt) {
    return {
      isTrialActive: true,
      daysRemaining: TRIAL_DAYS,
      trialEndsAt: null,
      hasTrialExpired: false,
      creditsRemaining: user.creditsRemaining || 0,
      showCountdownBanner: false,
      showHardWall: false,
      lifetimeAccess: user.lifetimeAccess,
    };
  }

  const hasTrialExpired = now > trialEndsAt;
  const daysRemaining = hasTrialExpired
    ? 0
    : Math.ceil(
        (trialEndsAt.getTime() - now.getTime()) / (24 * 60 * 60 * 1000),
      );

  // A Founding Trial business sees the countdown from its first notice, so the
  // app is never behind the email. One day more, because the email counts calendar
  // days and this counts part days up. Read only in the days it could matter.
  const bannerDays =
    !hasTrialExpired &&
    daysRemaining > T_MINUS_BANNER_DAYS &&
    daysRemaining <= END_NOTICE_DAYS[0] + 1 &&
    // Unreadable means the ordinary banner, a few days later, not a broken page.
    (await ownersInProgramme(prisma, [userId]).catch(() => new Set<string>())).has(userId)
      ? END_NOTICE_DAYS[0] + 1
      : T_MINUS_BANNER_DAYS;
  const showCountdownBanner =
    !hasTrialExpired && daysRemaining > 0 && daysRemaining <= bannerDays;
  // RA-7439: an expired trial keeps the dashboard. The wall is at
  // report creation (RA-7462), not a hard redirect.
  const showHardWall = false;

  return {
    isTrialActive: !hasTrialExpired,
    daysRemaining,
    trialEndsAt,
    hasTrialExpired,
    creditsRemaining: user.creditsRemaining || 0,
    showCountdownBanner,
    showHardWall,
    lifetimeAccess: user.lifetimeAccess,
  };
}

/**
 * Check if a trial user can perform actions
 * Returns false if trial has expired (regardless of credits remaining)
 */
export async function canTrialUserPerformAction(
  userId: string,
): Promise<{ allowed: boolean; reason?: string }> {
  const trialStatus = await getTrialStatus(userId);

  if (!trialStatus) {
    return { allowed: false, reason: "User not found" };
  }

  // Not a trial user
  if (trialStatus.trialEndsAt === null && !trialStatus.isTrialActive) {
    return { allowed: true };
  }

  // Trial has expired
  if (trialStatus.hasTrialExpired) {
    return {
      allowed: false,
      reason:
        "Your free trial has ended. Please subscribe to continue using RestoreAssist.",
    };
  }

  return { allowed: true };
}

/**
 * Handle expired trials - update subscription status
 * Call this periodically or on user access
 */
export async function handleExpiredTrials(): Promise<number> {
  if (isLicenceEnforcedNow()) return 0;
  const now = new Date();

  // Find all trial users whose trial has expired
  const result = await prisma.user.updateMany({
    where: {
      subscriptionStatus: "TRIAL",
      trialEndsAt: {
        lt: now,
      },
    },
    data: {
      subscriptionStatus: "EXPIRED",
      creditsRemaining: 0,
    },
  });

  return result.count;
}

/**
 * Check and update a single user's trial status if expired
 */
export async function checkAndUpdateTrialStatus(
  userId: string,
): Promise<boolean> {
  if (!userId || isLicenceEnforcedNow()) {
    return false;
  }
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      subscriptionStatus: true,
      trialEndsAt: true,
    },
  });

  if (!user || user.subscriptionStatus !== "TRIAL") {
    return false;
  }

  const now = new Date();
  const trialEndsAt = user.trialEndsAt ? new Date(user.trialEndsAt) : null;

  if (trialEndsAt && now > trialEndsAt) {
    // Conditional write: a founding-trial grant (or any extension) that commits
    // after the read above moves trialEndsAt, so this no longer matches and the
    // new trial survives instead of being overwritten with EXPIRED.
    const { count } = await prisma.user.updateMany({
      where: { id: userId, subscriptionStatus: "TRIAL", trialEndsAt },
      data: {
        subscriptionStatus: "EXPIRED",
        creditsRemaining: 0,
      },
    });
    return count > 0; // Trial was expired
  }

  return false; // Trial still active
}
