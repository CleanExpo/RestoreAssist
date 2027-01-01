import { strictNumber } from "./strict-number";

/** The discount and shipping an invoice carries, in the units it stores. */
export interface StoredAdjustments {
  discountAmount: number | null; // cents
  discountPercentage: number | null;
  shippingAmount: number | null; // cents
}

/** What a new invoice starts from. */
export const NO_ADJUSTMENTS: StoredAdjustments = {
  discountAmount: null,
  discountPercentage: null,
  shippingAmount: null,
};

type SentAdjustments = { [K in keyof StoredAdjustments]?: unknown };

/** NaN for anything that is not a number, which validateAdjustments refuses. */
const sentValue = (value: unknown): number | null =>
  value === null || value === undefined || value === "" ? null : strictNumber(value);

/**
 * The adjustments an edited invoice ends up with.
 *
 * A field left out keeps its saved value; null (or 0) clears it. An invoice
 * has one discount: setting an amount clears a saved percentage, and the other
 * way round. An amount wins if both are sent, as it does in the totals.
 *
 * Totals and saved fields must both come from this result. Working out the
 * totals from the request alone let a discount that was left out stay saved
 * while the total ignored it.
 */
export function mergeAdjustments(
  saved: StoredAdjustments,
  sent: SentAdjustments,
): StoredAdjustments {
  // Older invoices can hold both discounts. Only the amount ever counted, so
  // clearing it must not bring the percentage to life.
  const held = saved.discountAmount
    ? { ...saved, discountPercentage: null }
    : saved;
  const pick = (key: keyof StoredAdjustments) =>
    sent[key] === undefined ? held[key] : sentValue(sent[key]);

  let discountAmount = pick("discountAmount");
  let discountPercentage = pick("discountPercentage");
  if (sent.discountAmount !== undefined && discountAmount) {
    discountPercentage = null;
  } else if (sent.discountPercentage !== undefined && discountPercentage) {
    discountAmount = null;
  } else if (discountAmount) {
    discountPercentage = null;
  }
  return {
    discountAmount,
    discountPercentage,
    shippingAmount: pick("shippingAmount"),
  };
}
