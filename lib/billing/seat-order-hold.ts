import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";

/** A server that stops mid-order holds up the owner's next one for this long. */
const HOLD_MS = 5 * 60_000;
/** After an unclear answer, how long Stripe may still be applying the order. */
const UNCLEAR_MS = 2 * 60_000;

/** For the Stripe calls an order makes: together well inside the hold. */
export const SEAT_ORDER_STRIPE_LIMITS = { timeout: 20_000, maxNetworkRetries: 1 } as const;

/** Stripe answered, and did nothing. Any other error may hide an order that went through. */
const REFUSED_BY_STRIPE = new Set([
  "StripeCardError",
  "StripeInvalidRequestError",
  "StripeAuthenticationError",
  "StripePermissionError",
  "StripeRateLimitError",
]);

export interface SeatOrderHold {
  /** Call just before asking Stripe to sell. Throws when the order took so long that another may have started. */
  renew(): Promise<void>;
  /** Renews, then runs the call that charges. An unclear failure keeps the hold, so no order is checked against a count still moving. */
  charge<T>(call: () => Promise<T>): Promise<T>;
}

/**
 * Runs one owner's seat order at a time. An order checks the seats held, then sells;
 * two at once would both pass the check and bill twice, or one total would replace the
 * other. Returns null, with nothing run, when another order is still going through.
 *
 * The hold is a saved row, not a database lock: no connection waits on Stripe, and
 * losing one ends nothing.
 */
export async function oneSeatOrderAtATime<T>(
  db: PrismaClient,
  ownerId: string,
  order: (hold: SeatOrderHold) => Promise<T>,
): Promise<T | null> {
  const cacheKey = `seat-order:${ownerId}`;
  const token = randomUUID();
  const now = Date.now();
  await db.idempotencyRecord.deleteMany({ where: { cacheKey, expiresAt: { lt: new Date(now) } } });
  const taken = await db.idempotencyRecord.createMany({
    data: [
      { cacheKey, scope: "seat-order", key: ownerId, fingerprint: token, expiresAt: new Date(now + HOLD_MS) },
    ],
    skipDuplicates: true,
  });
  if (taken.count !== 1) return null;

  let unclear = false;
  const renew = async () => {
    const renewed = await db.idempotencyRecord.updateMany({
      where: { cacheKey, fingerprint: token, expiresAt: { gt: new Date() } },
      data: { expiresAt: new Date(Date.now() + HOLD_MS) },
    });
    if (renewed.count !== 1) throw new Error("The seat order took too long and was stopped before Stripe was asked");
  };
  try {
    return await order({
      renew,
      async charge(call) {
        await renew();
        try {
          return await call();
        } catch (error) {
          unclear = !REFUSED_BY_STRIPE.has((error as { type?: string } | null)?.type ?? "");
          throw error;
        }
      },
    });
  } finally {
    // Best effort: the order has its answer, and a hold left behind ends by itself.
    const mine = { cacheKey, fingerprint: token };
    try {
      if (unclear) {
        await db.idempotencyRecord.updateMany({ where: mine, data: { expiresAt: new Date(Date.now() + UNCLEAR_MS) } });
      } else {
        await db.idempotencyRecord.deleteMany({ where: mine });
      }
    } catch (error) {
      console.error("[seat-order] could not end the hold", error);
    }
  }
}
