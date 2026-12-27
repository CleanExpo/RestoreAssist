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

// Each has its own entry, so clearing one never touches another tab's.
const prefix = (invoiceId: string) => `invoice-payment:${invoiceId}:`;

export function readPaymentIntents(invoiceId: string): PaymentIntent[] {
  try {
    return Object.keys(localStorage)
      .filter((name) => name.startsWith(prefix(invoiceId)))
      .sort()
      .flatMap((name) => {
        try {
          const saved = JSON.parse(localStorage.getItem(name) ?? "null");
          return typeof saved?.key === "string" &&
            typeof saved.details === "string" &&
            typeof saved.body === "string"
            ? [saved as PaymentIntent]
            : [];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

/**
 * True once it is really kept. Storage can be off or full, and a payment sent
 * without this could be recorded twice after a reload, so do not send it.
 */
export function savePaymentIntent(invoiceId: string, intent: PaymentIntent): boolean {
  try {
    localStorage.setItem(prefix(invoiceId) + intent.key, JSON.stringify(intent));
    return readPaymentIntents(invoiceId).some(({ key }) => key === intent.key);
  } catch {
    return false;
  }
}

export function clearPaymentIntent(invoiceId: string, key: string) {
  try {
    localStorage.removeItem(prefix(invoiceId) + key);
  } catch {
    // It stays, and the same details are sent again under the same key.
  }
}
