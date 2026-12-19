/**
 * RA-8602: the one owner of how a screen shows a cost-library rate.
 *
 * The cost-library routes pass their replies through `moneySafe`, so a
 * caller who may not see prices (a technician) receives `rate: null`. A
 * hidden rate is shown as "Price hidden". It is never formatted as a number,
 * never treated as zero and never copied into an estimate.
 *
 * RA-9101 item 4: screens declare a server rate as `CostItemRate`, a type the
 * compiler will not let them use as a number (no arithmetic, no number
 * methods, no `?? 0` into a number, no number field). The only ways to use
 * one are the functions below. None of them hands back a plain number that
 * could be null: `readCostItemRate` says "hidden" or gives the amount, and
 * the caller must check which before it can reach the amount. `isRateHidden`
 * is a plain boolean on purpose: it no longer narrows a rate to a number.
 * `cost-item-rate.type.test.ts` proves the compiler refuses those uses;
 * `cost-item-rate.guard.test.ts` refuses a raw rate read in a screen.
 */

declare const SERVER_RATE: unique symbol;

/**
 * A rate as a cost-library route sent it: a number, or null when withheld
 * from this caller. Opaque on purpose: read it with the functions below.
 */
export type CostItemRate = { readonly [SERVER_RATE]: "CostItemRate" };

/** A rate read through the owner: withheld, or shown with its amount. */
export type ReadRate =
  | { readonly hidden: true }
  | { readonly hidden: false; readonly amount: number };

export const PRICE_HIDDEN_LABEL = "Price hidden";

/** The value the route actually sent. Used only inside this file. */
function raw(rate: CostItemRate | null | undefined): number | null {
  const value = rate as unknown;
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** True when the API withheld the rate from this caller. */
export function isRateHidden(rate: CostItemRate | null | undefined): boolean {
  return raw(rate) === null;
}

/** The rate, read once: hidden, or shown with its amount. */
export function readCostItemRate(
  rate: CostItemRate | null | undefined,
): ReadRate {
  const value = raw(rate);
  return value === null ? { hidden: true } : { hidden: false, amount: value };
}

/** A form or grid input's starting text: the rate, or empty when withheld. */
export function rateInputValue(rate: CostItemRate | null | undefined): string {
  const value = raw(rate);
  return value === null ? "" : String(value);
}

/** "65.00" for a CSV cell, or empty when the rate was withheld. */
export function rateAmount(rate: CostItemRate | null | undefined): string {
  const value = raw(rate);
  return value === null ? "" : value.toFixed(2);
}

/** "$65.00", "$65.00/hr", or "Price hidden" when the rate was withheld. */
export function formatCostItemRate(
  rate: CostItemRate | null | undefined,
  unit?: string,
): string {
  if (isRateHidden(rate)) return PRICE_HIDDEN_LABEL;
  const money = `$${rateAmount(rate)}`;
  return unit ? `${money}/${unit}` : money;
}
