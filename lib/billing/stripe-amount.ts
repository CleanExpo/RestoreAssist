/**
 * Stripe gives amounts in the currency's smallest unit. Most currencies have
 * two decimals, yen has none and dinar has three. Stripe also sends these two
 * with two decimals although the currency itself has none.
 * https://docs.stripe.com/currencies#special-cases
 */
const STRIPE_TWO_DECIMALS = ["ISK", "UGX"];

const CURRENCIES = new Set(Intl.supportedValuesOf("currency"));

/** Null for what isn't a currency. */
function decimalsOf(currency: string): number | null {
  if (typeof currency !== "string" || !CURRENCIES.has(currency.toUpperCase())) return null;
  if (STRIPE_TWO_DECIMALS.includes(currency.toUpperCase())) return 2;
  return (
    new Intl.NumberFormat("en-AU", { style: "currency", currency }).resolvedOptions()
      .maximumFractionDigits ?? 2
  );
}

/**
 * A Stripe amount in whole units of its currency: 9900 AUD is 99, 9900 JPY is
 * 9900. Null when it can't be one: Stripe charges whole, positive amounts.
 */
export function amountFromStripe(smallestUnits: number, currency: string): number | null {
  const decimals = decimalsOf(currency);
  if (decimals === null || !Number.isSafeInteger(smallestUnits) || smallestUnits < 0) return null;
  return smallestUnits / 10 ** decimals;
}

export const amountInWords = (smallestUnits: number, currency: string): string | null =>
  amountFromStripe(smallestUnits, currency)?.toFixed(decimalsOf(currency) ?? 2) ?? null;
