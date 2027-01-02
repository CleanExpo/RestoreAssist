/** Dollars from an accounting system in cents, or null when they can't be read. */
export function externalCents(value: unknown): number | null {
  const plain = typeof value === "string" && /^\d+(\.\d+)?$/.test(value.trim()) ? Number(value) : value;
  if (typeof plain !== "number" || !Number.isFinite(plain) || plain < 0) return null;
  const cents = Math.round(plain * 100);
  // Less than half a cent isn't nothing.
  if (cents === 0 && plain !== 0) return null;
  return Number.isSafeInteger(cents) ? cents : null;
}

/**
 * What is wrong with the total an accounting system gave back, or null. It adds
 * the tax up its own way, so it may be a cent out for each line that has tax.
 * Any more, and the customer would owe one amount here and another there.
 */
export function externalTotalProblem(
  invoice: { totalIncGST: number; currency?: string | null; lineItems?: Array<{ gstRate?: number | null }> | null },
  saved: { total?: unknown; currency?: unknown } | null | undefined,
): string | null {
  if (
    invoice.currency &&
    typeof saved?.currency === "string" &&
    saved.currency.toUpperCase() !== invoice.currency.toUpperCase()
  ) {
    return `The invoice was sent, but it is in ${saved.currency} there and ${invoice.currency} here. Check it in your accounting system.`;
  }
  // Asked for and not given isn't the same as agreeing.
  const noCurrency = saved && "currency" in saved && typeof saved.currency !== "string";
  const total = externalCents(saved?.total);
  if (total === null || noCurrency) {
    return "The invoice was sent, but its total there couldn't be read. Check it in your accounting system, then sync it again.";
  }
  const allowed = (invoice.lineItems ?? []).filter((line) => line.gstRate !== 0).length;
  if (Math.abs(total - invoice.totalIncGST) <= allowed) return null;
  const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;
  return `The invoice was sent, but its total there is ${dollars(total)} and here it is ${dollars(invoice.totalIncGST)}. Check it in your accounting system.`;
}
