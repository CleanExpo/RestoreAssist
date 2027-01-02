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
}));
vi.mock("@/lib/stripe", () => ({ stripe: stripeApi }));

import { prisma } from "@/lib/prisma";
import { COMPLIMENTARY_PRICE_ID } from "../founding-trial-grant";
import {
  applyRecurringAddonSubscription,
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
    stripeApi.subscriptions.retrieve.mockReset();
    stripeApi.subscriptions.list.mockReset();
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
    stripeApi.subscriptions.retrieve.mockImplementation(async (id: string) => both.find((s) => s.id === id));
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
    stripeApi.subscriptions.retrieve.mockResolvedValue(sub(NEW, "active", 200));
    await applyRecurringAddonSubscription(sub(OLD, "active", 100));
    expect(await row()).toEqual({ active: true, stripeSubscriptionId: NEW });
    await applyRecurringAddonSubscription(sub(OLD, "canceled", 100));
    expect(await row()).toEqual({ active: true, stripeSubscriptionId: NEW });
  });

  it("a new purchase takes the row from an ended one, switched off or not", async () => {
    await hold(true, OLD);
    stripeApi.subscriptions.retrieve.mockResolvedValue(sub(OLD, "canceled", 100));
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
    stripeApi.subscriptions.retrieve
      .mockImplementationOnce(async () => {
        await touch(false);
        await touch(true);
        return sub(NEW, "past_due", 200);
      })
      .mockResolvedValue(sub(NEW, "active", 200));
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
});
