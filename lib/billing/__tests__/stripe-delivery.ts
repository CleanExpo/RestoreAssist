import { vi } from "vitest";

type Held = { id: string };
const held = new Map<string, Held>();

/** A Stripe that holds what was last delivered of each subscription. */
export const stripeOfDeliveries = {
  subscriptions: {
    retrieve: vi.fn(async (id: string) => {
      const now = held.get(id);
      if (!now) throw Object.assign(new Error("No such subscription"), { code: "resource_missing" });
      return now;
    }),
    list: vi.fn(async () => ({ data: [] as Held[], has_more: false })),
  },
};

/** A handler of events whose subscription reads in Stripe as the event has it. */
export const delivering =
  <S extends Held, R>(handle: (subscription: S) => Promise<R>) =>
  (subscription: S): Promise<R> => {
    held.set(subscription.id, subscription);
    return handle(subscription);
  };
