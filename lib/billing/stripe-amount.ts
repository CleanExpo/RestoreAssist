/**
 * Stripe gives amounts in the currency's smallest unit. Most currencies have
 * two decimals, yen has none and dinar has three. Stripe also sends these two
 * with two decimals although the currency itself has none.
 * https://docs.stripe.com/currencies#special-cases
 */
const STRIPE_TWO_DECIMALS = ["ISK", "UGX"];

const decimalsOf = (currency: string) =>
  STRIPE_TWO_DECIMALS.includes(currency.toUpperCase())
    ? 2
    : (new Intl.NumberFormat("en-AU", { style: "currency", currency }).resolvedOptions()
        .maximumFractionDigits ?? 2);

/** A Stripe amount in whole units of its currency: 9900 AUD is 99, 9900 JPY is 9900. */
export const amountFromStripe = (smallestUnits: number, currency: string) =>
  smallestUnits / 10 ** decimalsOf(currency);

export const amountInWords = (smallestUnits: number, currency: string) =>
  amountFromStripe(smallestUnits, currency).toFixed(decimalsOf(currency));
