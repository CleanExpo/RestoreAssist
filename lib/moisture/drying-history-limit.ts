/**
 * RA-9240: how many readings a drying answer may read, and whether that cut the
 * history short. A reading left out could be the wet one, so a cut-short history
 * is "not enough evidence", never dry and never a date.
 */

// More readings than any real job holds; a bound, not a business rule.
export const MAX_DRYING_READINGS = 5000;

/** Ask for one more than the limit, so a full page and a cut-short one differ. */
export function dryingHistoryTake(limit: number = MAX_DRYING_READINGS): number {
  return limit + 1;
}

export function dryingHistory<T>(
  rows: readonly T[],
  limit: number = MAX_DRYING_READINGS,
): { readings: T[]; cutShort: boolean } {
  return { readings: rows.slice(0, limit), cutShort: rows.length > limit };
}
