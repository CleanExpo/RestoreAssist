import { oneTabAtATime } from "@/lib/one-tab-at-a-time";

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
  /** When it was first sent. */
  at?: number;
}

/** Whose payment, on which invoice: a shared browser never mixes two people's. */
export interface PaymentOwner {
  userId: string;
  invoiceId: string;
}

// Each has its own entry, so clearing one never touches another tab's.
const prefix = ({ userId, invoiceId }: PaymentOwner) =>
  `invoice-payment:${userId}:${invoiceId}:`;

export function readPaymentIntents(on: PaymentOwner): PaymentIntent[] {
  try {
    return Object.keys(localStorage)
      .filter((name) => name.startsWith(prefix(on)))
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
export function savePaymentIntent(on: PaymentOwner, intent: PaymentIntent): boolean {
  try {
    localStorage.setItem(prefix(on) + intent.key, JSON.stringify(intent));
    return readPaymentIntents(on).some(({ key }) => key === intent.key);
  } catch {
    return false;
  }
}

export function clearPaymentIntent(on: PaymentOwner, key: string) {
  try {
    localStorage.removeItem(prefix(on) + key);
  } catch {
    // It stays, and the same details are sent again under the same key.
  }
}

/**
 * Asks the server about every try whose answer never came, and forgets the ones
 * it can answer for. Returns those that were recorded, so the person is told
 * and an equal payment made later is not taken for one of them.
 *
 * One that was not recorded may still be on its way for a while. Until then it
 * is kept, so that the same details go out as the same request.
 */
const STILL_ARRIVING_MS = 5 * 60_000;

export async function settlePaymentIntents(on: PaymentOwner): Promise<PaymentIntent[]> {
  const recorded: PaymentIntent[] = [];
  for (const intent of readPaymentIntents(on)) {
    const outcome = await fetch(
      `/api/invoices/${on.invoiceId}/payments?attempt=${encodeURIComponent(intent.key)}`,
    )
      .then(async (response) => (response.ok ? (await response.json()).outcome : null))
      .catch(() => null);
    if (outcome !== "recorded" && outcome !== "not-recorded") continue;
    if (outcome === "not-recorded" && Date.now() - (intent.at ?? 0) < STILL_ARRIVING_MS) continue;
    clearPaymentIntent(on, intent.key);
    if (outcome === "recorded") recorded.push(intent);
  }
  return recorded;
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
  on: PaymentOwner,
  typed: { amount: number } & Record<string, unknown>,
  amountDue: number,
): Promise<ChosenPayment> {
  return oneTabAtATime(prefix(on), (): ChosenPayment => {
    const details = JSON.stringify(typed);
    const unanswered = readPaymentIntents(on);
    const sameAgain = unanswered.find((sent) => sent.details === details);
    if (sameAgain) {
      return savePaymentIntent(on, sameAgain)
        ? { intent: sameAgain }
        : { refused: "not-kept" };
    }
    // Not for one already sent: it may be why less is owing now.
    if (typed.amount > amountDue) return { refused: "over-balance" };
    if (unanswered.some((sent) => !sent.warned)) {
      for (const sent of unanswered) {
        savePaymentIntent(on, { ...sent, warned: true });
      }
      return { refused: "check-last-try" };
    }
    const intent = {
      key: `invoice-payment:${crypto.randomUUID()}`,
      details,
      at: Date.now(),
      // The balance on screen: a page left open must not add to a payment it
      // does not show.
      body: JSON.stringify({ ...typed, expectedAmountDue: amountDue }),
    };
    if (!savePaymentIntent(on, intent)) return { refused: "not-kept" };
    // The person has looked for these and gone on without them.
    for (const sent of unanswered) clearPaymentIntent(on, sent.key);
    return { intent };
  }, () => ({ refused: "not-kept" }));
}
