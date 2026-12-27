/**
 * The Idempotency-Key for recording a payment, worked out from the version of
 * the invoice on screen and the payment's details. Another tab or a reload that
 * shows the same version sends the same key, so a payment whose answer was lost
 * is not recorded twice. Recording it changes the invoice, and with it the key,
 * so a second payment of the same amount still goes through.
 *
 * `answered` counts the clear answers this page has had: after a refusal, a new
 * try is a new request.
 */
export async function paymentKey(
  invoice: { id: string; updatedAt?: string },
  body: string,
  answered: number,
): Promise<string> {
  const seen = JSON.stringify([invoice.id, invoice.updatedAt ?? "", body, answered]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(seen));
  const hex = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `invoice-payment:${hex}`;
}
