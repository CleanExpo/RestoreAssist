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

/**
 * True once it is really kept. Storage can be off or full, and a payment sent
 * without this could be recorded twice after a reload, so do not send it.
 */
export function savePaymentIntent(invoiceId: string, intent: PaymentIntent): boolean {
  try {
    localStorage.setItem(storageKey(invoiceId), JSON.stringify(intent));
    return readPaymentIntent(invoiceId)?.key === intent.key;
  } catch {
    return false;
  }
}

/** Only the one that was answered: another tab may have sent a newer one. */
export function clearPaymentIntent(invoiceId: string, key: string) {
  if (readPaymentIntent(invoiceId)?.key !== key) return;
  try {
    localStorage.removeItem(storageKey(invoiceId));
  } catch {
    // It stays, and the same details are sent again under the same key.
  }
}
