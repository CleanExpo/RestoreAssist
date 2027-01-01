/**
 * When a month's report allowance starts again: the first of next month. The
 * month is counted from the first, because a month after 31 January is March.
 */
export const firstOfNextMonth = (now: Date) => new Date(now.getFullYear(), now.getMonth() + 1, 1);
