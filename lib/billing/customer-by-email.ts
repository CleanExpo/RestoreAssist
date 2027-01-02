import type Stripe from "stripe";
import { prisma } from "@/lib/prisma";
import { stripe } from "@/lib/stripe";
import { everySubscriptionOf, isBilled, pickPlan, withProducts } from "./customer-subscriptions";
import { isOver } from "./billing-period";
import { ownerAllows } from "./live-base-subscription";

const MAX_PAGES = 20;

async function everyCustomerWith(email: string): Promise<Stripe.Customer[]> {
  const all: Stripe.Customer[] = [];
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const { data, has_more } = await stripe.customers.list({
      email,
      limit: 100,
      ...(all.length ? { starting_after: all[all.length - 1].id } : {}),
    });
    all.push(...data);
    if (!has_more || data.length === 0) return all;
  }
  throw new Error("Too many Stripe customers have this email to read them all");
}

/**
 * The Stripe customer with an account's email, for an account that has none on
 * file. Several people can share a billing address, and one person can have
 * several customers. One that names another user, that another account holds, or
 * whose subscriptions name another user is passed over. Of the rest, the one
 * with the plan comes first, then the one that names this account (`named`).
 * One that is only alike by email is no proof of whose it is.
 */
export async function customerByEmail(account: {
  id: string;
  email: string | null;
}): Promise<{ id: string | null; named: boolean; somebodyElses: boolean }> {
  const none = { id: null, named: false };
  if (!account.email) return { ...none, somebodyElses: false };
  const customers = await everyCustomerWith(account.email);
  let best: { id: string; named: boolean; rank: number } | null = null;
  for (const customer of customers) {
    if (!ownerAllows(customer, account.id)) continue;
    const holder = await prisma.user.findUnique({
      where: { stripeCustomerId: customer.id },
      select: { id: true },
    });
    if (holder && holder.id !== account.id) continue;
    const named = customer.metadata?.userId === account.id;
    const all = await everySubscriptionOf(customer.id);
    if (!named && all.some((sub) => !ownerAllows(sub, account.id))) continue;
    const read = await Promise.all(all.map((sub) => (isOver(sub) ? sub : withProducts(sub))));
    const has = (usable: (sub: Stripe.Subscription) => boolean) =>
      pickPlan(read, { id: account.id, subscriptionId: null }, customer.id, usable).plan !== null;
    const rank = (has(isBilled) ? 4 : has((sub) => !isOver(sub)) ? 2 : 0) + Number(named);
    if (!best || rank > best.rank) best = { id: customer.id, named, rank };
  }
  return best
    ? { id: best.id, named: best.named, somebodyElses: false }
    : { ...none, somebodyElses: customers.length > 0 };
}
