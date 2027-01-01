/**
 * RA-8708 / RA-8709 / RA-8713 — in-memory stand-ins shared by the tests that
 * end a base plan through the real webhook route and the real reconcile cron.
 *
 * `state.stripe` is what Stripe holds now. `stripe.subscriptions.cancel`
 * changes it, so a test can see what the readers do after a refund. The email
 * ledger and the in-app notices are kept here too, so "told once" is counted on
 * the real notice owner (lib/billing/subscription-notice.ts), not on a mock.
 *
 * Used from vi.mock factories with `await import(...)`, so the test file and
 * the mocked modules share one copy of `state`.
 */
import { vi } from "vitest";

type Row = Record<string, any>;

export const state = {
  users: [] as Row[],
  webhookEvents: new Map<string, Row>(),
  history: new Map<string, Row>(),
  stripe: new Map<string, Row>(),
  /** invoice id -> subscription id */
  invoices: new Map<string, string | null>(),
  /** payment intent id -> invoice id */
  invoicePayments: new Map<string, string>(),
  /** Thrown by the next subscriptions.cancel, once. */
  cancelFailure: null as Error | null,
  ledger: new Map<string, { status: string; sends: number }>(),
  notices: new Set<string>(),
};

export function resetState(): void {
  state.users = [];
  state.webhookEvents.clear();
  state.history.clear();
  state.stripe.clear();
  state.invoices.clear();
  state.invoicePayments.clear();
  state.cancelFailure = null;
  state.ledger.clear();
  state.notices.clear();
}

const matches = (row: Row, where: Row): boolean =>
  Object.entries(where).every(([k, v]) => {
    if (k === "AND") return (v as Row[]).every((w) => matches(row, w));
    if (k === "OR") return (v as Row[]).some((w) => matches(row, w));
    if (v === undefined) return true;
    if (v && typeof v === "object" && "not" in v)
      return row[k] != null && row[k] !== v.not;
    if (v && typeof v === "object" && "in" in v)
      return (v.in as unknown[]).includes(row[k]);
    if (v && typeof v === "object" && "lt" in v) return row[k] < v.lt;
    return row[k] === v;
  });

const apply = (row: Row, data: Row) => {
  for (const [k, v] of Object.entries(data)) {
    if (v === undefined) continue;
    row[k] =
      v && typeof v === "object" && "increment" in v ? row[k] + v.increment : v;
  }
};

const pick = (row: Row, select?: Row) => {
  if (!select) return { ...row };
  const out: Row = {};
  for (const key of Object.keys(select)) if (select[key]) out[key] = row[key];
  return out;
};

export function prismaDouble(): Row {
  const find = async ({ where, select }: Row) => {
    const row = state.users.find((u) => matches(u, where));
    return row ? pick(row, select) : null;
  };
  const client: Row = {
    user: {
      findFirst: find,
      findUnique: find,
      findMany: async ({ where, select }: Row) =>
        state.users.filter((u) => matches(u, where)).map((u) => pick(u, select)),
      count: async () => 0,
      update: async ({ where, data }: Row) => {
        const row = state.users.find((u) => matches(u, where));
        if (!row) throw Object.assign(new Error("no row"), { code: "P2025" });
        apply(row, data);
        return { ...row };
      },
      updateMany: async ({ where, data }: Row) => {
        const rows = state.users.filter((u) => matches(u, where));
        rows.forEach((r) => apply(r, data));
        return { count: rows.length };
      },
    },
    featureEntitlement: { findMany: async () => [] },
    stripeWebhookEvent: {
      create: async ({ data }: Row) => {
        if (state.webhookEvents.has(data.stripeEventId))
          throw Object.assign(new Error("unique"), { code: "P2002" });
        state.webhookEvents.set(data.stripeEventId, {
          ...data,
          createdAt: new Date(),
        });
      },
      findUnique: async ({ where }: Row) =>
        state.webhookEvents.get(where.stripeEventId) ?? null,
      updateMany: async ({ where, data }: Row) => {
        const row = state.webhookEvents.get(where.stripeEventId);
        if (row) Object.assign(row, data);
        return { count: row ? 1 : 0 };
      },
    },
    subscriptionEvent: {
      findUnique: async ({ where }: Row) =>
        state.history.get(where.stripeEventId) ?? null,
      findMany: async ({ where }: Row) =>
        [...state.history.values()].filter((row) => row.userId === where.userId),
      create: async ({ data }: Row) => {
        if (data.stripeEventId && state.history.has(data.stripeEventId))
          throw Object.assign(new Error("unique"), { code: "P2002" });
        // One with no event of Stripe's is a row of its own, so two are seen.
        const id = data.stripeEventId ?? `own-${state.history.size}`;
        state.history.set(id, { id, createdAt: new Date(), ...data });
        return { id };
      },
    },
  };
  client.$transaction = async (work: (tx: unknown) => Promise<unknown>) => {
    const users = structuredClone(state.users);
    const history = new Map(state.history);
    const ledger = new Map(
      [...state.ledger].map(([k, v]) => [k, { ...v }] as const),
    );
    try {
      return await work(client);
    } catch (err) {
      state.users.splice(0, state.users.length, ...users);
      state.history = history;
      state.ledger = ledger;
      throw err;
    }
  };
  return client;
}

const missing = () =>
  Object.assign(new Error("No such subscription"), { code: "resource_missing" });

export function stripeDouble(constructEvent: ReturnType<typeof vi.fn>): Row {
  return {
    webhooks: { constructEvent },
    events: {
      retrieve: vi.fn(async () => constructEvent.mock.results.at(-1)?.value),
    },
    subscriptions: {
      retrieve: vi.fn(async (id: string) => {
        const now = state.stripe.get(id);
        if (!now) throw missing();
        return structuredClone(now);
      }),
      list: vi.fn(async () => ({ data: [] })),
      cancel: vi.fn(async (id: string) => {
        if (state.cancelFailure) {
          const failure = state.cancelFailure;
          state.cancelFailure = null;
          throw failure;
        }
        const now = state.stripe.get(id);
        if (!now) throw missing();
        // Stripe refuses to cancel a subscription that is already cancelled.
        if (now.status === "canceled") {
          throw Object.assign(
            new Error("This subscription has already been canceled."),
            { type: "StripeInvalidRequestError" },
          );
        }
        now.status = "canceled";
        return structuredClone(now);
      }),
    },
    invoices: {
      retrieve: vi.fn(async (id: string) => {
        const sub = state.invoices.get(id) ?? null;
        return {
          id,
          parent: sub ? { subscription_details: { subscription: sub } } : null,
        };
      }),
    },
    invoicePayments: {
      list: vi.fn(async ({ payment }: Row) => {
        const invoice = state.invoicePayments.get(payment.payment_intent);
        return { data: invoice ? [{ invoice }] : [] };
      }),
    },
    customers: { retrieve: vi.fn(async () => ({ deleted: true })) },
  };
}

/** The email ledger: one send per idempotency key, as lib/email-delivery-ledger. */
export function ledgerDouble(): Row {
  return {
    queueEmailDelivery: async ({ idempotencyKey }: Row) => {
      if (!state.ledger.has(idempotencyKey))
        state.ledger.set(idempotencyKey, { status: "FAILED", sends: 0 });
    },
    deliverEmailOnce: async ({ idempotencyKey, send }: Row) => {
      const row = state.ledger.get(idempotencyKey) ?? {
        status: "FAILED",
        sends: 0,
      };
      state.ledger.set(idempotencyKey, row);
      if (row.status === "SENT") return { kind: "already-sent" };
      await send();
      row.status = "SENT";
      row.sends++;
      return { kind: "sent" };
    },
  };
}

/** In-app notices: a fixed id is written once, as lib/notifications. */
export function notificationsDouble(): Row {
  const once = (id: string) => {
    state.notices.add(id);
  };
  return {
    notifySubscriptionCancelled: async (_u: string, _d: string, id: string) =>
      once(id),
    notifyPaymentFailed: async (_u: string, _a: string, id: string) => once(id),
  };
}

/** Emails sent, by idempotency key. */
export function sendsFor(key: string): number {
  return state.ledger.get(key)?.sends ?? 0;
}
