import { prisma } from "@/lib/prisma";
import type { Prisma } from "@prisma/client";
import {
  getEffectiveSubscription,
  getOrganizationOwner,
} from "@/lib/organization-credits";
import { checkAndUpdateTrialStatus } from "@/lib/trial-handling";
import { PRICING_CONFIG } from "@/lib/pricing";
import {
  isExpiredTrialStatus,
  isExpiredTrialWindow,
  trialExpiredRefusal,
} from "@/lib/billing/trial-expired-pay-route";
import { REPORT_CREATION_CREDITS_ROUTE } from "@/lib/billing/trial-expired-pay-route";
import type { WorkspaceAiKeySource } from "@/lib/ai/resolve-workspace-ai-key";

/**
 * What a report charge did. `charged: false` means nothing was charged:
 * chargeDeferredReport returns it for a report whose charge was already taken
 * (or that was never deferred). Since founder
 * ruling R6 (21/12/2026) a trial with no credits left is refused, never let
 * through uncharged. A refund is owed only for a charge that was made: pass
 * this back to refundCreditsAndTrackUsage.
 *
 * `counter` records which owner counter the charge moved: a trial credit, a
 * paid monthly slot, or neither. The refund reverses exactly that counter, so
 * an owner who moves from TRIAL to ACTIVE between the charge and a failed
 * create is never refunded against the wrong one. Every charge from
 * deductCreditsAndTrackUsage sets it; when it is absent the refund falls back
 * to the owner's plan at refund time, as before.
 */
export type ReportChargeCounter = "trial" | "monthly" | null;

export interface ReportCharge {
  charged: boolean;
  counter?: ReportChargeCounter;
}

export interface ReportChargeOptions {
  /**
   * Whose AI key the work will run on, when the caller resolved it before
   * charging. Since founder ruling R6 (21/12/2026) it no longer changes the
   * trial answer: a trial with no credits left is refused on any key. Kept so
   * callers can record the source.
   */
  aiKeySource?: WorkspaceAiKeySource;
}

/**
 * Founder ruling R6, Phill McGurk, 21/12/2026: the free trial is a hard limit
 * of its report credits (10 for new sign-ups, R1), whatever AI key is used.
 * It overrides the 30/11/2026 trial full plan (D-030) for report credits only:
 * add-ons, seats and integrations on a trial are unchanged, and so are paid
 * plans. Recorded as D-037.
 */
export const TRIAL_REPORT_LIMIT_CODE = "TRIAL_REPORT_LIMIT" as const;

export function trialReportLimitRefusal(): {
  allowed: false;
  reason: string;
  code: typeof TRIAL_REPORT_LIMIT_CODE;
  payRoute: string;
} {
  const n = PRICING_CONFIG.free.trialReportCredits;
  return {
    allowed: false,
    reason: `Your free trial includes ${n} reports, and you have used them all. Choose a plan to keep creating reports.`,
    code: TRIAL_REPORT_LIMIT_CODE,
    payRoute: REPORT_CREATION_CREDITS_ROUTE,
  };
}

/**
 * Founder ruling R9, Phill McGurk, 21/12/2026: every report counts toward a
 * paid plan's monthly allowance, including reports started from the inspection
 * form and reports created by integration imports. At the allowance the
 * customer is told so and sent to the add-on packs / upgrade page. Recorded as
 * D-042. The reason text is the one the create routes already showed.
 */
export const MONTHLY_REPORT_LIMIT_CODE = "MONTHLY_REPORT_LIMIT" as const;
export const MONTHLY_REPORT_LIMIT_REASON =
  "Monthly report limit reached. Please purchase an add-on pack to create more reports.";

export function monthlyReportLimitRefusal(): {
  allowed: false;
  reason: string;
  code: typeof MONTHLY_REPORT_LIMIT_CODE;
  payRoute: string;
} {
  return {
    allowed: false,
    reason: MONTHLY_REPORT_LIMIT_REASON,
    code: MONTHLY_REPORT_LIMIT_CODE,
    payRoute: REPORT_CREATION_CREDITS_ROUTE,
  };
}

/**
 * The refusal to show after the owner's charge threw INSUFFICIENT_CREDITS:
 * the trial's limit on a trial (R6), the monthly allowance on a paid plan (R9).
 */
export async function reportLimitRefusalFor(userId: string): Promise<{
  allowed: false;
  reason: string;
  code: typeof TRIAL_REPORT_LIMIT_CODE | typeof MONTHLY_REPORT_LIMIT_CODE;
  payRoute: string;
}> {
  const sub = await getEffectiveSubscription(userId).catch(() => null);
  return sub?.subscriptionStatus === "TRIAL"
    ? trialReportLimitRefusal()
    : monthlyReportLimitRefusal();
}

/**
 * F3 (RA-6929/6930/6931) — stable, self-contained base report limits keyed on
 * the free-text `subscriptionPlan` string stored on the user row.
 *
 * This map is DELIBERATELY decoupled from `PRICING_CONFIG`. The billing-catalog
 * collapse retired the Yearly SKU from `PRICING_CONFIG.pricing`, but existing
 * ACTIVE subscribers are grandfathered (clarification C4) and still carry
 * `subscriptionPlan = "Yearly Plan"` / `"Lifetime"`. If the resolver read the
 * catalog, those users would silently drop to 50 the moment `pricing.yearly`
 * was deleted. Resolving from this stable map preserves 70/999 forever;
 * unknown/null plans fall back to the base 50 (never a lower silent value).
 *
 * RA-7714: only the RETIRED plans are decoupled. The live Monthly Plan and the
 * fallback read the one plan allowance (PRICING_CONFIG.pricing.monthly
 * .reportLimit), so what is enforced is what /pricing and the Subscription
 * page state.
 */
/** Base monthly report limit for any plan not in {@link PLAN_REPORT_LIMITS}. */
export const DEFAULT_REPORT_LIMIT: number =
  PRICING_CONFIG.pricing.monthly.reportLimit;

export const PLAN_REPORT_LIMITS: Record<string, number> = {
  Lifetime: 999,
  "Yearly Plan": 70,
  "Monthly Plan": DEFAULT_REPORT_LIMIT,
};

/**
 * Resolve the base monthly report limit for a stored `subscriptionPlan` string.
 * Grandfathered legacy plans keep their historical limit; anything unknown or
 * null resolves to the base 50 — never a silent drop below it.
 */
export function resolveBaseReportLimit(
  subscriptionPlan: string | null | undefined,
): number {
  if (!subscriptionPlan) return DEFAULT_REPORT_LIMIT;
  return PLAN_REPORT_LIMITS[subscriptionPlan] ?? DEFAULT_REPORT_LIMIT;
}

export interface ReportLimitInfo {
  baseLimit: number;
  addonReports: number;
  monthlyReportsUsed: number;
  availableReports: number;
  hasUnlimited: boolean;
}

/**
 * Get the user's report limit information
 */
export async function getUserReportLimits(
  userId: string,
): Promise<ReportLimitInfo> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      subscriptionStatus: true,
      subscriptionPlan: true,
      addonReports: true,
      monthlyReportsUsed: true,
      monthlyResetDate: true,
      createdAt: true,
      lifetimeAccess: true,
    },
  });

  // Query add-on purchases separately (in case Prisma client hasn't been regenerated)
  let addonPurchases: Array<{ reportLimit: number; purchasedAt: Date }> = [];
  try {
    addonPurchases = await prisma.addonPurchase.findMany({
      where: {
        userId: userId,
        status: "COMPLETED",
      },
      select: {
        reportLimit: true,
        purchasedAt: true,
      },
      // Rule 3 — bound every findMany. This feeds a reduce-sum of add-on
      // reportLimits; 1000 completed purchases for one user is unreachable, so
      // the cap never truncates real data yet closes the unbounded-growth risk.
      take: 1000,
    });
  } catch {
    // If AddonPurchase model doesn't exist yet, just use addonReports field
  }

  if (!user) {
    throw new Error("User not found");
  }

  // Check if monthly usage needs to be reset
  const now = new Date();
  const shouldReset =
    !user.monthlyResetDate ||
    (user.monthlyResetDate && now > user.monthlyResetDate);

  if (shouldReset) {
    // Reset monthly usage
    const nextReset = new Date(now);
    nextReset.setMonth(nextReset.getMonth() + 1);
    nextReset.setDate(1); // First day of next month
    nextReset.setHours(0, 0, 0, 0);

    // Only while it is still due: another request may have begun the month and
    // counted its report since this was read.
    const reset = await prisma.user.updateMany({
      where: { id: userId, monthlyResetDate: user.monthlyResetDate },
      data: {
        monthlyReportsUsed: 0,
        monthlyResetDate: nextReset,
      },
    });
    const current =
      reset.count > 0
        ? { monthlyReportsUsed: 0, monthlyResetDate: nextReset }
        : await prisma.user.findUniqueOrThrow({
            where: { id: userId },
            select: { monthlyReportsUsed: true, monthlyResetDate: true },
          });
    user.monthlyReportsUsed = current.monthlyReportsUsed;
    user.monthlyResetDate = current.monthlyResetDate;
  }

  // RA-7747 — mirror getEffectiveSubscription's lifetimeAccess overrides
  // exactly. Lifetime buyers are normally stored with a CANCELED/null status;
  // reading the raw status gave them a 0 allowance after canCreateReport had
  // already treated them as ACTIVE.
  const effStatus = user.lifetimeAccess ? "ACTIVE" : user.subscriptionStatus;
  const effPlan = user.lifetimeAccess ? "Lifetime" : user.subscriptionPlan;

  // For trial users, use credits system
  if (effStatus === "TRIAL") {
    return {
      baseLimit: 0,
      addonReports: 0,
      monthlyReportsUsed: 0,
      availableReports: 0,
      hasUnlimited: false,
    };
  }

  // For active subscribers, calculate limits
  if (effStatus === "ACTIVE") {
    // F3 — resolve the base limit from the stable PLAN_REPORT_LIMITS map so
    // grandfathered "Yearly Plan" (70) and "Lifetime" (999) users survive the
    // catalog collapse instead of silently dropping to 50.
    const baseLimit = resolveBaseReportLimit(effPlan);

    // Calculate add-on reports: sum of all completed purchases from AddonPurchase table
    // This is the source of truth for purchased add-ons
    let addonReportsFromPurchases = 0;
    if (addonPurchases && addonPurchases.length > 0) {
      addonReportsFromPurchases = addonPurchases.reduce(
        (sum, purchase) => sum + purchase.reportLimit,
        0,
      );
    }

    // The user.addonReports field may contain signup bonus (10 reports)
    // We need to check if signup bonus was applied by comparing with purchases
    // If addonReports field is higher than purchases, it likely includes signup bonus
    const userAddonReports = user.addonReports || 0;

    // Use the maximum to ensure we include signup bonus if it exists
    // This handles the case where signup bonus is in the field but not yet in purchases
    const addonReports = Math.max(addonReportsFromPurchases, userAddonReports);

    const monthlyReportsUsed = user.monthlyReportsUsed || 0;
    const totalLimit = baseLimit + addonReports;
    const availableReports = Math.max(0, totalLimit - monthlyReportsUsed);

    return {
      baseLimit,
      addonReports,
      monthlyReportsUsed,
      availableReports,
      hasUnlimited: false,
    };
  }

  // No active subscription
  return {
    baseLimit: 0,
    addonReports: 0,
    monthlyReportsUsed: 0,
    availableReports: 0,
    hasUnlimited: false,
  };
}

/**
 * Check if user can create a report
 * For Managers/Technicians, checks the Admin's organization credits
 */
export async function canCreateReport(
  userId: string,
): Promise<{
  allowed: boolean;
  reason?: string;
  code?: string;
  payRoute?: string;
}> {
  // Get effective subscription (Admin's for Managers/Technicians, own for Admins)
  const effectiveSub = await getEffectiveSubscription(userId);

  if (!effectiveSub) {
    return { allowed: false, reason: "User not found" };
  }

  // RA-7462 — an ended trial (still TRIAL, or already flipped to EXPIRED)
  // refuses report creation with the subscribe URL, not a silent credits wall.
  if (
    isExpiredTrialStatus(effectiveSub.subscriptionStatus) ||
    isExpiredTrialWindow(
      effectiveSub.subscriptionStatus,
      effectiveSub.trialEndsAt,
    )
  ) {
    if (effectiveSub.subscriptionStatus === "TRIAL") {
      await checkAndUpdateTrialStatus(effectiveSub.id);
    }
    return trialExpiredRefusal();
  }

  // Trial users: the 15-day trial is CAPPED at a fixed report-credit grant
  // (PRICING_CONFIG.free.trialReportCredits). A report may be created only
  // while BOTH conditions hold: still inside the trial window AND credits
  // remain. When either fails, block with the matching reason. (API key
  // required when actually creating the report.)
  if (effectiveSub.subscriptionStatus === "TRIAL") {
    const trialExpired = await checkAndUpdateTrialStatus(effectiveSub.id);
    if (trialExpired) {
      return trialExpiredRefusal();
    }
    if (
      effectiveSub.trialEndsAt &&
      new Date() > new Date(effectiveSub.trialEndsAt)
    ) {
      return trialExpiredRefusal();
    }
    // Founder ruling R6 (21/12/2026): a hard limit, whatever AI key is used.
    // The atomic charge in deductCreditsAndTrackUsage is what actually holds
    // it under concurrency; this is the early, friendly answer.
    if ((effectiveSub.creditsRemaining ?? 0) <= 0) {
      return trialReportLimitRefusal();
    }
    return { allowed: true };
  }

  // Active subscribers use monthly limits
  if (effectiveSub.subscriptionStatus === "ACTIVE") {
    // For active subscribers, get limits from the owner's account
    const ownerId = await getOrganizationOwner(userId);
    const targetUserId = ownerId || userId;
    const limits = await getUserReportLimits(targetUserId);
    if (limits.availableReports > 0) {
      return { allowed: true };
    }
    return monthlyReportLimitRefusal();
  }

  return {
    allowed: false,
    reason: "Active subscription required to create reports.",
  };
}

/**
 * Check if user can create bulk reports
 * For Managers/Technicians, checks the Admin's organization credits
 */
export async function canCreateBulkReports(
  userId: string,
  count: number,
): Promise<{ allowed: boolean; reason?: string }> {
  // Get effective subscription (Admin's for Managers/Technicians, own for Admins)
  const effectiveSub = await getEffectiveSubscription(userId);

  if (!effectiveSub) {
    return { allowed: false, reason: "User not found" };
  }

  // Trial users: capped at the trial report-credit grant. Bulk creation must
  // fit inside both the trial window AND the remaining credit balance.
  if (
    isExpiredTrialStatus(effectiveSub.subscriptionStatus) ||
    isExpiredTrialWindow(
      effectiveSub.subscriptionStatus,
      effectiveSub.trialEndsAt,
    )
  ) {
    return trialExpiredRefusal();
  }

  if (effectiveSub.subscriptionStatus === "TRIAL") {
    if (
      effectiveSub.trialEndsAt &&
      new Date() > new Date(effectiveSub.trialEndsAt)
    ) {
      return trialExpiredRefusal();
    }
    const trialCreditsRemaining = effectiveSub.creditsRemaining ?? 0;
    // Founder ruling R6: a hard limit, whatever AI key is used.
    if (trialCreditsRemaining < count) {
      return {
        allowed: false,
        reason: `Your free trial includes ${PRICING_CONFIG.free.trialReportCredits} reports. You need ${count} and have ${trialCreditsRemaining} left. Choose a plan to keep creating reports.`,
      };
    }
    return { allowed: true };
  }

  // Active subscribers use monthly limits
  if (effectiveSub.subscriptionStatus === "ACTIVE") {
    // For active subscribers, get limits from the owner's account
    const ownerId = await getOrganizationOwner(userId);
    const targetUserId = ownerId || userId;
    const limits = await getUserReportLimits(targetUserId);
    if (limits.availableReports >= count) {
      return { allowed: true };
    }
    return {
      allowed: false,
      reason: `Insufficient monthly reports. You need ${count} reports but only have ${limits.availableReports} available. Please purchase an add-on pack to create more reports.`,
    };
  }

  return {
    allowed: false,
    reason: "Active subscription required to create reports.",
  };
}

/**
 * Increment monthly report usage
 */
export async function incrementReportUsage(userId: string): Promise<void> {
  // Get the organization owner (Admin) - they own the subscription
  const ownerId = await getOrganizationOwner(userId);
  const targetUserId = ownerId || userId;

  const user = await prisma.user.findUnique({
    where: { id: targetUserId },
    select: {
      subscriptionStatus: true,
      monthlyReportsUsed: true,
      monthlyResetDate: true,
    },
  });

  if (!user) {
    throw new Error("User not found");
  }

  // Only increment for active subscribers (trial users use credits)
  if (user.subscriptionStatus === "ACTIVE") {
    // RA-1313 — race-safe reset-or-increment. Previous read-then-update was
    // susceptible to: Req A + Req B both see shouldReset=true, both write
    // monthlyReportsUsed=1 → counter under-counts, user exceeds plan limit.
    // Fix: atomic updateMany with a WHERE guard on monthlyResetDate. If
    // the row matches (reset is due and no other caller has reset yet),
    // count === 1 and we're done. Otherwise fall through to increment.
    const now = new Date();
    const nextReset = new Date(now);
    nextReset.setMonth(nextReset.getMonth() + 1);
    nextReset.setDate(1);
    nextReset.setHours(0, 0, 0, 0);

    const resetResult = await prisma.user.updateMany({
      where: {
        id: targetUserId,
        OR: [{ monthlyResetDate: null }, { monthlyResetDate: { lt: now } }],
      },
      data: {
        monthlyReportsUsed: 1,
        monthlyResetDate: nextReset,
      },
    });

    if (resetResult.count === 0) {
      // Another request already did the reset (or the month hasn't rolled).
      // Either way, a plain atomic increment is correct.
      await prisma.user.update({
        where: { id: targetUserId },
        data: {
          monthlyReportsUsed: { increment: 1 },
        },
      });
    }
  }
}

/**
 * Deduct credits and track usage for team hierarchy
 * - Deducts credits from Admin's account (for trial users)
 * - Increments monthly usage on Admin's account (for active subscribers)
 * - Tracks usage for Manager (if technician is creating)
 * - Tracks usage for the creator
 */
export async function deductCreditsAndTrackUsage(
  creatorUserId: string,
  transactionClient?: Prisma.TransactionClient,
  // Recorded by callers; no longer changes the charge (R6, R9).
  _options: ReportChargeOptions = {},
): Promise<ReportCharge> {
  const db = transactionClient ?? prisma;
  // Get the organization owner (Admin) - they own the subscription
  const ownerId = await getOrganizationOwner(creatorUserId);
  const adminId = ownerId || creatorUserId;

  // Get creator's info to check if they have a manager
  const creator = await db.user.findUnique({
    where: { id: creatorUserId },
    select: {
      role: true,
      managedById: true,
      totalCreditsUsed: true,
    },
  });

  if (!creator) {
    throw new Error("Creator user not found");
  }

  // Get admin's subscription info
  const admin = await db.user.findUnique({
    where: { id: adminId },
    select: {
      subscriptionStatus: true,
      trialEndsAt: true,
      subscriptionPlan: true,
      addonReports: true,
      creditsRemaining: true,
      totalCreditsUsed: true,
      monthlyReportsUsed: true,
      monthlyResetDate: true,
      lifetimeAccess: true,
    },
  });

  if (!admin) {
    throw new Error("Admin user not found");
  }
  // The same plan canCreateReport let through (RA-7747): lifetime buyers are
  // usually stored as cancelled, and their reports count like anybody's.
  const status = admin.lifetimeAccess ? "ACTIVE" : admin.subscriptionStatus;
  const plan = admin.lifetimeAccess ? "Lifetime" : admin.subscriptionPlan;

  const charged = true;
  let counter: ReportChargeCounter = null;
  // Handle trial users - atomically check-and-deduct credits from admin.
  // Using updateMany with creditsRemaining >= 1 as a WHERE condition makes the
  // check and deduct a single atomic operation, preventing the TOCTOU race where
  // two concurrent requests both read balance > 0 and both succeed.
  if (status === "TRIAL") {
    const result = await db.user.updateMany({
      where: { id: adminId, creditsRemaining: { gte: 1 } },
      data: {
        creditsRemaining: { decrement: 1 },
        totalCreditsUsed: { increment: 1 },
      },
    });
    if (result.count === 0) {
      // Founder ruling R6 (21/12/2026): no credits left means no report, on
      // any AI key. The guarded updateMany above is the atomic check.
      throw new Error("INSUFFICIENT_CREDITS");
    }
    counter = "trial";
  } else if (status === "ACTIVE") {
    // RA-6968 — the paid monthly cap is enforced ATOMICALLY here, not by the
    // caller's earlier canCreateReport() check. That check-then-increment split
    // is a TOCTOU: two concurrent creates both read availableReports > 0 and
    // both increment, pushing a paid account past its monthly limit.
    //
    // Resolve the cap (base plan + purchased add-on packs) the same way
    // getUserReportLimits does, so the check and the write never disagree.
    const baseLimit = resolveBaseReportLimit(plan);
    let addonFromPurchases = 0;
    try {
      const purchases = await db.addonPurchase.findMany({
        where: { userId: adminId, status: "COMPLETED" },
        select: { reportLimit: true },
        // Rule 3 — bound every findMany. Runs on the paid-report-creation hot
        // path; 1000 completed add-on purchases per admin is unreachable, so the
        // cap leaves the reduce-sum semantics unchanged.
        take: 1000,
      });
      addonFromPurchases = purchases.reduce((sum, p) => sum + p.reportLimit, 0);
    } catch {
      // AddonPurchase model may not exist in every deployment — fall back to
      // the denormalised addonReports field, matching getUserReportLimits.
    }
    const addonReports = Math.max(addonFromPurchases, admin.addonReports ?? 0);
    const totalLimit = baseLimit + addonReports;

    // RA-1313 — race-safe monthly rollover. Two team members creating on the
    // 1st must not both observe shouldReset=true and clobber each other's
    // increment. A fresh period's first report is always under the cap, so the
    // reset writes monthlyReportsUsed = 1 unconditionally.
    const now = new Date();
    const nextReset = new Date(now);
    nextReset.setMonth(nextReset.getMonth() + 1);
    nextReset.setDate(1);
    nextReset.setHours(0, 0, 0, 0);

    const resetResult = await db.user.updateMany({
      where: {
        id: adminId,
        OR: [{ monthlyResetDate: null }, { monthlyResetDate: { lt: now } }],
      },
      data: {
        monthlyReportsUsed: 1,
        monthlyResetDate: nextReset,
      },
    });

    if (resetResult.count === 0) {
      // No rollover this call — atomically increment ONLY while strictly under
      // the cap (rule 6, never read-then-write). count === 0 means the limit is
      // already reached: block by throwing the shared INSUFFICIENT_CREDITS
      // sentinel every caller already maps to HTTP 402.
      const incResult = await db.user.updateMany({
        where: { id: adminId, monthlyReportsUsed: { lt: totalLimit } },
        data: { monthlyReportsUsed: { increment: 1 } },
      });
      if (incResult.count === 0) {
        throw new Error("INSUFFICIENT_CREDITS");
      }
    }
    counter = "monthly";
  }

  // Track usage for manager (if technician is creating and has a manager)
  if (creator.role === "USER" && creator.managedById) {
    await db.user.update({
      where: { id: creator.managedById },
      data: {
        totalCreditsUsed: {
          increment: 1,
        },
      },
    });
  }

  // Track usage for the creator (only if creator is not the admin)
  // If creator is admin, their totalCreditsUsed was already incremented when deducting credits
  if (creatorUserId !== adminId) {
    await db.user.update({
      where: { id: creatorUserId },
      data: {
        totalCreditsUsed: {
          increment: 1,
        },
      },
    });
  }

  return { charged, counter };
}

/**
 * Founder ruling R10, Phill McGurk, 21/12/2026 (D-043): starting a job from
 * the inspection form with a client costs nothing. Its shell report is created
 * with `reportChargePending: true`, and the charge (a trial credit, or a paid
 * plan's monthly slot, R9) is taken here, once, when the report is first
 * generated or written.
 *
 * Race-safe: the pending flag is cleared by a guarded updateMany, so of any
 * number of concurrent first generations exactly one wins and is charged; the
 * rest get `{ charged: false }`. A report that was never deferred (charged when
 * it was created, or made before the ruling) is never charged here. If the
 * charge is refused (INSUFFICIENT_CREDITS) the flag is put back, so the report
 * stays owed and can be charged once the customer tops up.
 *
 * Pass the transaction client that writes the report, so a failed write rolls
 * the charge back with it.
 */
export async function chargeDeferredReport(
  reportId: string,
  creatorUserId: string,
  transactionClient?: Prisma.TransactionClient,
): Promise<ReportCharge> {
  const db = transactionClient ?? prisma;
  const claimed = await db.report.updateMany({
    where: { id: reportId, reportChargePending: true },
    data: { reportChargePending: false },
  });
  if (claimed.count === 0) return { charged: false, counter: null };
  try {
    return await deductCreditsAndTrackUsage(creatorUserId, transactionClient);
  } catch (error) {
    await db.report.updateMany({
      where: { id: reportId, reportChargePending: false },
      data: { reportChargePending: true },
    });
    throw error;
  }
}

/**
 * Give back a deferred first-report charge (R10) whose report write then
 * failed outside a transaction: the credit or slot is refunded and the report
 * is marked as owing its charge again. Best-effort, never throws (as
 * refundCreditsAndTrackUsage).
 */
export async function refundDeferredReportCharge(
  reportId: string,
  creatorUserId: string,
  charge: ReportCharge,
): Promise<void> {
  if (!charge.charged) return;
  await refundCreditsAndTrackUsage(creatorUserId, charge);
  await prisma.report
    .updateMany({
      where: { id: reportId, reportChargePending: false },
      data: { reportChargePending: true },
    })
    .catch((err: unknown) => {
      console.error(
        `[refundDeferredReportCharge] could not re-mark report ${reportId} as owing its charge:`,
        err instanceof Error ? err.message : err,
      );
    });
}

/**
 * The early, friendly refusal for a report that still owes its first-report
 * charge (R10) when the account has no report left: checked before AI tokens
 * are spent. Null when the report owes nothing or the account can pay. The
 * atomic charge is still chargeDeferredReport.
 */
export async function deferredReportRefusal(
  reportChargePending: boolean | null | undefined,
  userId: string,
): Promise<{ reason: string; code: string; payRoute: string } | null> {
  if (reportChargePending !== true) return null;
  const can = await canCreateReport(userId);
  if (can.allowed) return null;
  const fallback = await reportLimitRefusalFor(userId);
  return {
    reason: can.reason ?? fallback.reason,
    code: can.code ?? fallback.code,
    payRoute: can.payRoute ?? fallback.payRoute,
  };
}

/**
 * The 402 body every route sends when a report charge is refused: the reason,
 * the code and the upgrade / top-up path (R6, R9).
 */
export async function reportLimitResponseBody(userId: string): Promise<{
  error: string;
  code: string;
  payRoute: string;
  upgradeRequired: true;
}> {
  const r = await reportLimitRefusalFor(userId);
  return { error: r.reason, code: r.code, payRoute: r.payRoute, upgradeRequired: true };
}

/**
 * RA-1377 — Compensating refund for a charge that never produced a report.
 *
 * `deductCreditsAndTrackUsage` charges the user BEFORE the (slow, external) AI
 * generation + the report row is persisted. Those steps are deliberately NOT
 * wrapped in a DB transaction. So if anything between the deduct and a
 * successful `report.create` throws, the user has been billed a TRIAL credit /
 * monthly-usage slot but received no report — repeated transient failures
 * silently burn a paying user's quota.
 *
 * This is the exact inverse of `deductCreditsAndTrackUsage`: it re-credits the
 * admin's trial balance / decrements the admin's monthly usage and rolls back
 * the same `totalCreditsUsed` increments. It is the caller's responsibility to
 * invoke this EXACTLY ONCE per failed charge, and ONLY on a post-deduct,
 * pre-create failure path (never on the happy path).
 *
 * Safety properties:
 *  - Best-effort: a refund failure is logged and surfaced via the returned
 *    flag, never thrown — a failed refund must not mask the original error nor
 *    crash the request. Each leg is isolated so one failing leg doesn't abort
 *    the others.
 *  - Idempotent-friendly: every leg is a guarded atomic decrement
 *    (updateMany where counter gte 1). The DB-side guard — not a JS clamp —
 *    means a stray double-refund (or a refund of a charge that hit the trial
 *    floor) is a clean no-op: it can't drive a counter negative nor inflate
 *    creditsRemaining above a sane state.
 *
 * @returns `{ refunded }` — true if every leg that was attempted succeeded.
 */
export async function refundCreditsAndTrackUsage(
  creatorUserId: string,
  charge: ReportCharge = { charged: true },
): Promise<{ refunded: boolean }> {
  let allOk = true;

  const safe = async (label: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (err) {
      allOk = false;
      // Surface, don't swallow: a quota that fails to refund is a billing bug
      // we need visibility on. The original request error is handled by the
      // caller; this log is additive.
      console.error(
        `[refundCreditsAndTrackUsage] refund leg "${label}" failed for creator ${creatorUserId}:`,
        err instanceof Error ? err.message : err,
      );
    }
  };

  // Mirror the deduct's owner/creator resolution so we refund the same rows.
  const ownerId = await getOrganizationOwner(creatorUserId).catch(() => null);
  const adminId = ownerId || creatorUserId;

  const creator = await prisma.user
    .findUnique({
      where: { id: creatorUserId },
      select: { role: true, managedById: true },
    })
    .catch(() => null);

  // Only the subscription status is read here — the counter values are never
  // read-then-written; each leg below decrements atomically with a WHERE guard.
  const admin = await prisma.user
    .findUnique({
      where: { id: adminId },
      select: { subscriptionStatus: true, lifetimeAccess: true },
    })
    .catch(() => null);

  if (!admin) {
    console.error(
      `[refundCreditsAndTrackUsage] admin ${adminId} not found; cannot refund charge for creator ${creatorUserId}`,
    );
    return { refunded: false };
  }

  // --- Invert the admin-side charge ------------------------------------------
  // Guarded atomic decrement (rule 6) — the `gte: 1` WHERE guard replaces the
  // old JS clamp AND makes the refund race-safe: a concurrent create's atomic
  // increment can no longer be clobbered by an absolute write, and a refund
  // racing the monthly rollover can't stamp a stale prior-month value over the
  // freshly-reset counter.
  // Reverse exactly the counter the charge moved (charge.counter), not the
  // owner's plan now: the owner may have moved TRIAL -> ACTIVE in between. A
  // trial report that went ahead uncharged (trial full plan) has counter null
  // and is owed no credit back; only the usage-tracking legs below are
  // inverted. A charge without a counter (older callers) falls back to the
  // owner's plan at refund time.
  const refundCounter: ReportChargeCounter =
    charge.counter !== undefined
      ? charge.counter
      : admin.lifetimeAccess
        ? "monthly"
        : admin.subscriptionStatus === "TRIAL"
        ? charge.charged
          ? "trial"
          : null
        : admin.subscriptionStatus === "ACTIVE"
          ? "monthly"
          : null;
  if (refundCounter === "trial") {
    // Inverse of the trial charge: creditsRemaining +1, totalCreditsUsed -1.
    // Both live in one guarded write so a stray double-refund (totalCreditsUsed
    // already at the 0 floor) is a clean no-op — it can neither drive
    // totalCreditsUsed negative nor inflate creditsRemaining above a sane state.
    await safe("trial-admin", () =>
      prisma.user.updateMany({
        where: { id: adminId, totalCreditsUsed: { gte: 1 } },
        data: {
          creditsRemaining: { increment: 1 },
          totalCreditsUsed: { decrement: 1 },
        },
      }),
    );
  } else if (refundCounter === "monthly") {
    // Inverse of the monthly-usage increment — worth exactly one slot. The
    // `gte: 1` guard never decrements a freshly-reset 0 into the negatives.
    await safe("active-admin", () =>
      prisma.user.updateMany({
        where: { id: adminId, monthlyReportsUsed: { gte: 1 } },
        data: { monthlyReportsUsed: { decrement: 1 } },
      }),
    );
  }

  // --- Invert the manager-side usage tracking --------------------------------
  if (creator && creator.role === "USER" && creator.managedById) {
    const managerId = creator.managedById;
    await safe("manager", () =>
      prisma.user.updateMany({
        where: { id: managerId, totalCreditsUsed: { gte: 1 } },
        data: { totalCreditsUsed: { decrement: 1 } },
      }),
    );
  }

  // --- Invert the creator-side usage tracking (only if creator != admin) -----
  if (creatorUserId !== adminId) {
    await safe("creator", () =>
      prisma.user.updateMany({
        where: { id: creatorUserId, totalCreditsUsed: { gte: 1 } },
        data: { totalCreditsUsed: { decrement: 1 } },
      }),
    );
  }

  return { refunded: allOk };
}
