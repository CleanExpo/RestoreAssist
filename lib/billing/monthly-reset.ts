/**
 * When a month's report allowance starts again: the first of next month. The
 * month is counted from the first, because a month after 31 January is March.
 */
export const firstOfNextMonth = (now: Date) => new Date(now.getFullYear(), now.getMonth() + 1, 1);

/**
 * RA-6962 (review): what to write of the month's usage as a subscription goes
 * on the account. It starts again ONLY on a genuinely different subscription
 * id, never on a change of status, so that nobody gets the allowance twice from
 * one. Whoever puts the subscription on the account writes this with it: the
 * next to look finds the same id. A renewal is lib/report-limits.ts's.
 */
export const allowanceFor = (subscriptionId: string, heldSubscriptionId: string | null) =>
  subscriptionId === heldSubscriptionId
    ? {}
    : { monthlyReportsUsed: 0, monthlyResetDate: firstOfNextMonth(new Date()) };
