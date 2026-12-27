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

/**
 * One tab at a time for this invoice. Browsers without Web Locks run it
 * straight away; the server still refuses a payment worked out from an old
 * balance.
 */
function oneTabAtATime<T>(invoiceId: string, work: () => T): Promise<T> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  return locks
    ? (locks.request(`invoice-payment:${invoiceId}`, async () => work()) as Promise<T>)
    : Promise.resolve(work());
}

export type ChosenPayment =
  | { intent: PaymentIntent }
  | { refused: "over-balance" | "check-last-try" | "not-kept" };

/**
 * Picks the request to send and keeps it, in one step across tabs, so two tabs
 * paying the same thing send it under the same key.
 *
 * A try whose answer never came back may have been saved. The same details go
 * out again as the same request, so they cannot be recorded twice. Changed
 * details would be a second payment, so the person checks the list first.
 */
export function choosePaymentIntent(
  invoiceId: string,
  typed: { amount: number } & Record<string, unknown>,
  amountDue: number,
): Promise<ChosenPayment> {
  return oneTabAtATime(invoiceId, (): ChosenPayment => {
    const details = JSON.stringify(typed);
    const unanswered = readPaymentIntents(invoiceId);
    const sameAgain = unanswered.find((sent) => sent.details === details);
    if (sameAgain) {
      return savePaymentIntent(invoiceId, sameAgain)
        ? { intent: sameAgain }
        : { refused: "not-kept" };
    }
    // Not for one already sent: it may be why less is owing now.
    if (typed.amount > amountDue) return { refused: "over-balance" };
    if (unanswered.some((sent) => !sent.warned)) {
      for (const sent of unanswered) {
        savePaymentIntent(invoiceId, { ...sent, warned: true });
      }
      return { refused: "check-last-try" };
    }
    const intent = {
      key: `invoice-payment:${crypto.randomUUID()}`,
      details,
      // The balance on screen: a page left open must not add to a payment it
      // does not show.
      body: JSON.stringify({ ...typed, expectedAmountDue: amountDue }),
    };
    if (!savePaymentIntent(invoiceId, intent)) return { refused: "not-kept" };
    // The person has looked for these and gone on without them.
    for (const sent of unanswered) clearPaymentIntent(invoiceId, sent.key);
    return { intent };
  });
}
