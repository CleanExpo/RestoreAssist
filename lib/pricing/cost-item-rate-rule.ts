/**
 * RA-9101: the one rule for a price a cost-library line may be saved with.
 *
 * Every route that writes a cost-item rate calls `parseCostItemRate`:
 * create and edit (`app/api/cost-items`), import
 * (`app/api/cost-libraries/[id]/import`) and promote
 * (`app/api/cost-libraries/promote`). Before this file the import accepted a
 * negative price and promote had no upper limit, because each route kept its
 * own copy of the check.
 *
 * A rate is a finite number from 0 to MAX_COST_ITEM_RATE. A numeric string is
 * accepted only when the whole string is a number ("12.5", not "12abc"). A
 * typed 0 is kept: it is a deliberate waived fee, not a missing rate.
 */

export const MAX_COST_ITEM_RATE = 1_000_000;

export const COST_ITEM_RATE_RULE =
  "Rate must be a non-negative number up to 1,000,000";

/** The rate as a number, or null when it breaks the rule. */
export function parseCostItemRate(value: unknown): number | null {
  let n: number;
  if (typeof value === "number") {
    n = value;
  } else if (typeof value === "string" && value.trim() !== "") {
    n = Number(value.trim());
  } else {
    return null;
  }
  if (!Number.isFinite(n) || n < 0 || n > MAX_COST_ITEM_RATE) return null;
  return n === 0 ? 0 : n; // -0 is stored as 0
}
