import { prisma } from "@/lib/prisma";
import { stripe } from "@/lib/stripe";
import { ownerAllows } from "./live-base-subscription";

/**
 * The Stripe customer with an account's email, for an account that has none on
 * file. Several people can share a billing address, so a customer that names
 * another user, or that another account holds, is passed over.
 */
export async function customerByEmail(account: {
  id: string;
  email: string | null;
}): Promise<{ id: string | null; somebodyElses: boolean }> {
  if (!account.email) return { id: null, somebodyElses: false };
  const { data } = await stripe.customers.list({ email: account.email, limit: 100 });
  for (const customer of data) {
    if (!ownerAllows(customer, account.id)) continue;
    const holder = await prisma.user.findUnique({
      where: { stripeCustomerId: customer.id },
      select: { id: true },
    });
    if (!holder || holder.id === account.id) return { id: customer.id, somebodyElses: false };
  }
  return { id: null, somebodyElses: data.length > 0 };
}
