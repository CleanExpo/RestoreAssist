import { vi, type Mock } from "vitest";

/**
 * RA-8860 — `stripe.events` for webhook route tests that stub the signature
 * check: Stripe holds exactly the event that was delivered, so confirmation
 * returns it. The confirmation rule itself is tested in
 * confirm-stripe-event.test.ts and each route's event-confirmation.test.ts.
 */
export function eventsAsDelivered(constructEvent: Mock) {
  return {
    retrieve: vi.fn(async () => constructEvent.mock.results.at(-1)?.value),
  };
}
