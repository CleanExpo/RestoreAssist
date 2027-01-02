/** Lifetime access is bought once. Such an account has no subscription to follow. */
export const LIFETIME_PLAN = "Lifetime";
export const LIFETIME_CREDITS = 999999;

/** Older accounts have only the plan's name to say so, and no flag. */
export const hasLifetime = (user: {
  lifetimeAccess?: boolean | null;
  subscriptionStatus?: unknown;
  subscriptionPlan?: string | null;
}) =>
  Boolean(user.lifetimeAccess) ||
  (user.subscriptionStatus === "ACTIVE" && user.subscriptionPlan === LIFETIME_PLAN);
