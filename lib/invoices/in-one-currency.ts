/** What the totals leave out for a business with invoices in two currencies. */
export function inOneCurrency(
  figures: { currency?: string; otherCurrencies?: string[] } | null | undefined,
): string | null {
  const others = figures?.otherCurrencies ?? [];
  return others.length > 0
    ? `These totals are in ${figures?.currency}. Your invoices in ${others.join(" and ")} are not counted in them.`
    : null;
}
