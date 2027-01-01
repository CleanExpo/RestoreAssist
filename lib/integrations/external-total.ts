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
  const total = typeof saved?.total !== "number" && typeof saved?.total !== "string" ? NaN : Math.round(Number(saved.total) * 100);
  if (!Number.isFinite(total)) {
    return "The invoice was sent, but its total there couldn't be read. Check it in your accounting system, then sync it again.";
  }
  const allowed = (invoice.lineItems ?? []).filter((line) => line.gstRate !== 0).length;
  if (Math.abs(total - invoice.totalIncGST) <= allowed) return null;
  const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;
  return `The invoice was sent, but its total there is ${dollars(total)} and here it is ${dollars(invoice.totalIncGST)}. Check it in your accounting system.`;
}
