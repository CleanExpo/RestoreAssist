import type Stripe from "stripe";
import { prisma } from "@/lib/prisma";
import { stripe } from "@/lib/stripe";

/**
 * The buyer's one Stripe customer, created when they have none. Every purchase path
 * asks here: two started at once would each save their own, and a check for open
 * checkouts or running subscriptions on one would miss those on the other. The first
 * to be saved wins, and the other purchase uses it.
 */
export async function stripeCustomerFor(
  userId: string,
  details: Omit<Stripe.CustomerCreateParams, "metadata">,
): Promise<string> {
  const saved = async () =>
    (await prisma.user.findUnique({ where: { id: userId }, select: { stripeCustomerId: true } }))
      ?.stripeCustomerId;
  const already = await saved();
  if (already) return already;
  const created = await stripe.customers.create({ ...details, metadata: { userId } });
  const { count } = await prisma.user.updateMany({
    where: { id: userId, stripeCustomerId: null },
    data: { stripeCustomerId: created.id },
  });
  if (count === 1) return created.id;
  const winner = await saved();
  if (!winner) throw new Error("the Stripe customer could not be saved for this account");
  return winner;
}
