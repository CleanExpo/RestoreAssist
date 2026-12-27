/**
 * A payment sent from an invoice page and not yet clearly answered. It is kept
 * in the browser, so another tab or a reload sends the same request under the
 * same Idempotency-Key and the money is recorded once.
 */
export interface PaymentIntent {
  key: string;
  /** What the person typed. */
  details: string;
  /** The request as it was first sent. */
  body: string;
  /** The person was told it may be recorded, and went on to change it. */
  warned?: boolean;
}

const storageKey = (invoiceId: string) => `invoice-payment:${invoiceId}`;

export function readPaymentIntent(invoiceId: string): PaymentIntent | null {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey(invoiceId)) ?? "null");
    return typeof saved?.key === "string" &&
      typeof saved.details === "string" &&
      typeof saved.body === "string"
      ? saved
      : null;
  } catch {
    return null;
  }
}

export function savePaymentIntent(invoiceId: string, intent: PaymentIntent) {
  try {
    localStorage.setItem(storageKey(invoiceId), JSON.stringify(intent));
  } catch {
    // Storage can be off or full. The server still refuses a payment that was
    // worked out from an older balance.
  }
}

export function clearPaymentIntent(invoiceId: string) {
  try {
    localStorage.removeItem(storageKey(invoiceId));
  } catch {
    // As above.
  }
}
