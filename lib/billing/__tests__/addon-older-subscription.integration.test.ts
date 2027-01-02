/**
 * RA-8029 — real-database proof that a paid add-on survives everything that
 * happens to an older subscription for the same add-on. The unit tests model
 * how Prisma applies the write's filter; this one runs it on a migrated
 * Postgres. Stripe is a double: no network call is made.
 *
 * Runs only when DATABASE_URL is set (CI Unit Tests against a migrated
 * database, or `npm run test:db -- lib/billing`).
 */
import type Stripe from "stripe";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const stripeApi = vi.hoisted(() => ({
  subscriptions: { retrieve: vi.fn(), list: vi.fn() },
  products: { retrieve: vi.fn() },
}));
vi.mock("@/lib/stripe", () => ({ stripe: stripeApi }));

import { prisma } from "@/lib/prisma";
import { COMPLIMENTARY_PRICE_ID } from "../founding-trial-grant";
import {
  applyRecurringAddonSubscription as handle,
  fulfillRecurringAddonFromSession,
  syncRecurringAddonsFromStripe,
} from "../fulfill-recurring-addon";

if (process.env.RELEASE_DB_PROFILE === "1" && !process.env.DATABASE_URL) {
  throw new Error("RELEASE_DB_PROFILE requires DATABASE_URL; add-on ownership may not skip");
}

const HAS_DB = !!process.env.DATABASE_URL;
const S = `ra8029-${Date.now().toString(36)}`;
const OLD = `${S}-old`;
const NEW = `${S}-new`;
let ownerId = "";
let workspaceId = "";

const sub = (id: string, status: Stripe.Subscription.Status, created: number) =>
  ({
    id,
    status,
    created,
    metadata: { type: "bookkeeping_addon", sku: "BOOKKEEPING", workspaceId },
    items: { data: [{ price: { id: `${S}-price` }, quantity: 1 }] },
  }) as unknown as Stripe.Subscription;

/** What Stripe has of each; an event brings it up to date. */
const now = new Map<string, Stripe.Subscription>();
const stripeHas = (subscription: Stripe.Subscription) => now.set(subscription.id, subscription);
const applyRecurringAddonSubscription = (subscription: Stripe.Subscription) => {
  stripeHas(subscription);
  return handle(subscription);
};

const hold = (
  active: boolean,
  stripeSubscriptionId: string | null,
  stripePriceId = `${S}-price`,
) =>
  prisma.featureEntitlement.create({
    data: { workspaceId, sku: "BOOKKEEPING", active, stripeSubscriptionId, stripePriceId },
  });

const row = () =>
  prisma.featureEntitlement.findUnique({
    where: { workspaceId_sku: { workspaceId, sku: "BOOKKEEPING" } },
    select: { active: true, stripeSubscriptionId: true },
  });

describe.skipIf(!HAS_DB)("an add-on bought again, on a real database (RA-8029)", () => {
  beforeAll(async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const owner = await prisma.user.create({
      data: { email: `${S}-owner@test.local`, role: "ADMIN" },
    });
    ownerId = owner.id;
    const ws = await prisma.workspace.create({
      data: { name: `${S}-ws`, slug: `${S}-ws`, ownerId, status: "READY" },
    });
    workspaceId = ws.id;
  });

  beforeEach(async () => {
    await prisma.featureEntitlement.deleteMany({ where: { workspaceId } });
    now.clear();
    stripeApi.subscriptions.retrieve.mockReset();
    stripeApi.subscriptions.retrieve.mockImplementation(async (id: string) => now.get(id));
    stripeApi.subscriptions.list.mockReset();
    stripeApi.subscriptions.list.mockResolvedValue({ data: [] });
  });

  afterAll(async () => {
    if (workspaceId) {
      await prisma.featureEntitlement.deleteMany({ where: { workspaceId } });
      await prisma.workspace.delete({ where: { id: workspaceId } });
    }
    if (ownerId) await prisma.user.delete({ where: { id: ownerId } });
  });

  it("Check subscription leaves the paid one on", async () => {
    await hold(true, NEW);
    const both = [sub(NEW, "active", 200), sub(OLD, "canceled", 100)];
    stripeApi.subscriptions.list.mockResolvedValue({ data: both });
    both.forEach(stripeHas);
    await syncRecurringAddonsFromStripe("cus");
    expect(await row()).toEqual({ active: true, stripeSubscriptionId: NEW });
  });

  it("a late cancellation of the older one changes nothing", async () => {
    await hold(true, NEW);
    await applyRecurringAddonSubscription(sub(OLD, "canceled", 100));
    expect(await row()).toEqual({ active: true, stripeSubscriptionId: NEW });
  });

  it("a late active event for the older one, then its cancellation, changes nothing", async () => {
    await hold(true, NEW);
    stripeHas(sub(NEW, "active", 200));
    await applyRecurringAddonSubscription(sub(OLD, "active", 100));
    expect(await row()).toEqual({ active: true, stripeSubscriptionId: NEW });
    await applyRecurringAddonSubscription(sub(OLD, "canceled", 100));
    expect(await row()).toEqual({ active: true, stripeSubscriptionId: NEW });
  });

  it("a new purchase takes the row from an ended one, switched off or not", async () => {
    await hold(true, OLD);
    stripeHas(sub(OLD, "canceled", 100));
    await applyRecurringAddonSubscription(sub(NEW, "active", 200));
    expect(await row()).toEqual({ active: true, stripeSubscriptionId: NEW });

    await prisma.featureEntitlement.updateMany({
      where: { workspaceId },
      data: { active: false, stripeSubscriptionId: OLD },
    });
    await applyRecurringAddonSubscription(sub(NEW, "active", 200));
    expect(await row()).toEqual({ active: true, stripeSubscriptionId: NEW });
  });

  it("the row's own subscription still switches it off and on", async () => {
    await applyRecurringAddonSubscription(sub(NEW, "active", 200));
    await applyRecurringAddonSubscription(sub(NEW, "canceled", 200));
    expect(await row()).toEqual({ active: false, stripeSubscriptionId: NEW });
    await applyRecurringAddonSubscription(sub(NEW, "active", 200));
    expect(await row()).toEqual({ active: true, stripeSubscriptionId: NEW });
  });

  it("when the one holding the row ends, another still paid for takes it", async () => {
    await hold(true, NEW);
    stripeHas(sub(OLD, "active", 100));
    stripeApi.subscriptions.list.mockResolvedValue({ data: [sub(OLD, "active", 100)] });
    await applyRecurringAddonSubscription({ ...sub(NEW, "canceled", 200), customer: "cus" });
    expect(await row()).toEqual({ active: true, stripeSubscriptionId: OLD });
  });

  it("an old Stripe reading never replaces a row that was written since", async () => {
    const touch = async (active: boolean) => {
      await new Promise((r) => setTimeout(r, 5));
      await prisma.featureEntitlement.updateMany({ where: { workspaceId }, data: { active } });
    };
    await hold(true, NEW);
    stripeHas(sub(NEW, "active", 200));
    let asked = false;
    stripeApi.subscriptions.retrieve.mockImplementation(async (id: string) => {
      if (id !== NEW || asked) return now.get(id);
      asked = true;
      await touch(false);
      await touch(true);
      return sub(NEW, "past_due", 200);
    });
    await applyRecurringAddonSubscription(sub(OLD, "active", 100));
    expect(await row()).toEqual({ active: true, stripeSubscriptionId: NEW });

    stripeApi.subscriptions.list.mockImplementation(async () => {
      await touch(false);
      return { data: [sub(OLD, "active", 100)] };
    });
    await applyRecurringAddonSubscription({ ...sub(NEW, "canceled", 200), customer: "cus" });
    expect(await row()).toEqual({ active: false, stripeSubscriptionId: NEW });
  });

  it("a free Founding Trial row is untouched by either kind of event", async () => {
    await hold(true, null, COMPLIMENTARY_PRICE_ID);
    await applyRecurringAddonSubscription(sub(NEW, "active", 200));
    await applyRecurringAddonSubscription(sub(NEW, "canceled", 200));
    expect(await row()).toEqual({ active: true, stripeSubscriptionId: null });
  });

  const listing = (...data: Stripe.Subscription[]) => {
    data.forEach(stripeHas);
    stripeApi.subscriptions.list.mockResolvedValue({ data });
  };
  const checkout = (subscription: string) =>
    ({
      id: "cs_1",
      metadata: { type: "addon_subscription", sku: "BOOKKEEPING", workspaceId },
      subscription,
    }) as unknown as Stripe.Checkout.Session;

  it("a pack that only its product says is one is found too", async () => {
    stripeApi.products.retrieve.mockResolvedValue({ id: "prod_1", metadata: { sku: "BOOKKEEPING" } });
    listing({
      ...sub(NEW, "active", 200),
      metadata: { workspaceId },
      items: { data: [{ price: { id: `${S}-price`, product: "prod_1" }, quantity: 1 }] },
    } as unknown as Stripe.Subscription);
    expect(await syncRecurringAddonsFromStripe("cus")).toEqual({ examined: 1, granted: 1 });
    expect(await row()).toEqual({ active: true, stripeSubscriptionId: NEW });
  });

  it("an event that comes after the cancellation goes by what Stripe has now", async () => {
    await hold(false, NEW);
    stripeHas(sub(NEW, "canceled", 200));
    await handle(sub(NEW, "active", 200));
    expect(await row()).toEqual({ active: false, stripeSubscriptionId: NEW });
  });

  it("a paid checkout confirmed again after the cancellation turns nothing on, and says so", async () => {
    await hold(false, NEW);
    stripeHas(sub(NEW, "canceled", 200));
    expect(await fulfillRecurringAddonFromSession(checkout(NEW))).toMatchObject({ applied: false });
    expect(await row()).toEqual({ active: false, stripeSubscriptionId: NEW });
  });

  it("a checkout read before the cancellation is not written after it", async () => {
    await hold(true, NEW);
    const was = sub(NEW, "active", 200);
    let reads = 0;
    stripeApi.subscriptions.retrieve.mockImplementation(async () => {
      reads += 1;
      if (reads !== 2) return reads === 1 ? was : sub(NEW, "canceled", 200);
      await prisma.featureEntitlement.updateMany({ where: { workspaceId }, data: { active: false } });
      return was;
    });
    await fulfillRecurringAddonFromSession(checkout(NEW));
    expect(await row()).toEqual({ active: false, stripeSubscriptionId: NEW });
  });

  it("Check subscription hands the pack to the older one when the newer is found cancelled", async () => {
    await hold(true, NEW);
    stripeHas(sub(OLD, "active", 100));
    // The list still has both running.
    stripeApi.subscriptions.list.mockResolvedValue({
      data: [sub(OLD, "active", 100), sub(NEW, "active", 200)].map((each) => ({ ...each, customer: "cus" })),
    });
    let asked = 0;
    stripeApi.subscriptions.retrieve.mockImplementation(async (id: string) => {
      if (id !== NEW) return now.get(id);
      asked += 1;
      // It runs when the older one is turned away, and has ended by its own turn.
      return { ...sub(NEW, asked === 1 ? "active" : "canceled", 200), customer: "cus" };
    });
    await syncRecurringAddonsFromStripe("cus");
    expect(await row()).toEqual({ active: true, stripeSubscriptionId: OLD });
  });

  it("one that is over never hides an older one with something left to pay", async () => {
    listing(sub(OLD, "past_due", 100), sub(NEW, "canceled", 200));
    await syncRecurringAddonsFromStripe("cus");
    expect(await row()).toEqual({ active: false, stripeSubscriptionId: OLD });
  });

  it("two subscriptions for one pack count as one pack", async () => {
    listing(sub(OLD, "active", 100), sub(NEW, "active", 200));
    expect(await syncRecurringAddonsFromStripe("cus")).toEqual({ examined: 2, granted: 1 });
  });
});
