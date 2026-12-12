/**
 * RA-8602: the one owner of how a screen shows a cost-library rate.
 *
 * The cost-library routes pass their replies through `moneySafe`, so a
 * caller who may not see prices (a technician) receives `rate: null`. A
 * hidden rate is shown as "Price hidden". It is never formatted as a number,
 * never treated as zero and never copied into an estimate.
 *
 * Every screen that reads /api/cost-libraries or /api/cost-items calls this
 * file instead of formatting `rate` itself; `cost-item-rate.guard.test.ts`
 * fails on a screen that does not.
 */

export const PRICE_HIDDEN_LABEL = "Price hidden";

/** True when the API withheld the rate from this caller. */
export function isRateHidden(
  rate: number | null | undefined,
): rate is null | undefined {
  return typeof rate !== "number" || !Number.isFinite(rate);
}

/** The rate as a number, or null when withheld. Check null before using it. */
export function visibleRate(rate: number | null | undefined): number | null {
  return isRateHidden(rate) ? null : rate;
}

/** A form or grid input's starting text: the rate, or empty when withheld. */
export function rateInputValue(rate: number | null | undefined): string {
  return isRateHidden(rate) ? "" : String(rate);
}

/** "65.00" for a CSV cell, or empty when the rate was withheld. */
export function rateAmount(rate: number | null | undefined): string {
  return isRateHidden(rate) ? "" : rate.toFixed(2);
}

/** "$65.00", "$65.00/hr", or "Price hidden" when the rate was withheld. */
export function formatCostItemRate(
  rate: number | null | undefined,
  unit?: string,
): string {
  if (isRateHidden(rate)) return PRICE_HIDDEN_LABEL;
  const money = `$${rateAmount(rate)}`;
  return unit ? `${money}/${unit}` : money;
}
