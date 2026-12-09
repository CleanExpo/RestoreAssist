/**
 * Trial full plan (founder ruling 30/11/2026): a business on a current trial
 * is never refused for running out of report credits. The work runs on its own
 * AI key; credits still count down while there are any (they also decide the
 * platform-key fallback, lib/ai/platform-trial-credential.ts), and a report
 * that was not charged is never refunded a credit.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-11-30T00:00:00Z").getTime();
const at = (days: number) => new Date(NOW + days * DAY);

const { users, updateMany, getEffectiveSubscription } = vi.hoisted(() => ({
  users: new Map<string, Record<string, unknown>>(),
  updateMany: vi.fn(async () => ({ count: 0 })),
  getEffectiveSubscription: vi.fn(),
}));

vi.mock("@/lib/organization-credits", () => ({
  getOrganizationOwner: vi.fn(async () => null),
  getEffectiveSubscription,
}));
vi.mock("@/lib/trial-handling", () => ({
  checkAndUpdateTrialStatus: vi.fn(async () => false),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => users.get(where.id) ?? null),
      updateMany,
      update: vi.fn(async () => ({})),
    },
    addonPurchase: { findMany: vi.fn(async () => []) },
  },
}));

import {
  canCreateBulkReports,
  canCreateReport,
  deductCreditsAndTrackUsage,
  refundCreditsAndTrackUsage,
} from "@/lib/report-limits";
import { deductBulkCredits } from "@/lib/bulk-operations";

function owner(plan: { subscriptionStatus: string; trialEndsAt: Date | null }, credits = 0) {
  const row = {
    id: "owner",
    role: "ADMIN",
    managedById: null,
    subscriptionPlan: null,
    addonReports: 0,
    creditsRemaining: credits,
    totalCreditsUsed: 50,
    monthlyReportsUsed: 0,
    monthlyResetDate: null,
    ...plan,
  };
  users.set("owner", row);
  getEffectiveSubscription.mockResolvedValue(row);
  return row;
}

const onTrial = { subscriptionStatus: "TRIAL", trialEndsAt: at(20) };

beforeEach(() => {
  vi.clearAllMocks();
  users.clear();
  updateMany.mockResolvedValue({ count: 0 });
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

describe("a trial with no report credits left", () => {
  it("may still create a report", async () => {
    owner(onTrial, 0);
    expect((await canCreateReport("owner")).allowed).toBe(true);
  });

  it("may still create reports in bulk", async () => {
    owner(onTrial, 0);
    expect((await canCreateBulkReports("owner", 5)).allowed).toBe(true);
  });

  it("is not refused at the charge, and is told nothing was charged", async () => {
    owner(onTrial, 0);
    await expect(deductCreditsAndTrackUsage("owner")).resolves.toEqual({ charged: false, counter: null });
  });

  it("is never refunded a credit for a report that was not charged", async () => {
    owner(onTrial, 0);
    await refundCreditsAndTrackUsage("owner", { charged: false });
    const refundedCredit = updateMany.mock.calls.some(
      (c) => JSON.stringify(c).includes('"creditsRemaining":{"increment"'),
    );
    expect(refundedCredit).toBe(false);
  });

  it("is still refused when the work would run on the platform's key", async () => {
    owner(onTrial, 0);
    await expect(
      deductCreditsAndTrackUsage("owner", undefined, { aiKeySource: "platform" }),
    ).rejects.toThrow("INSUFFICIENT_CREDITS");
  });

  it("goes ahead uncharged when the work runs on its own key", async () => {
    owner(onTrial, 0);
    await expect(
      deductCreditsAndTrackUsage("owner", undefined, { aiKeySource: "byok" }),
    ).resolves.toEqual({ charged: false, counter: null });
  });

  it("is not refused a bulk reservation, and none is charged", async () => {
    owner(onTrial, 0);
    const r = await deductBulkCredits("owner", 3, "test");
    expect(r).toMatchObject({ success: true, charged: 0 });
  });
});

describe("a trial with credits left", () => {
  it("still spends a credit per report", async () => {
    owner(onTrial, 10);
    updateMany.mockResolvedValue({ count: 1 });
    await expect(deductCreditsAndTrackUsage("owner")).resolves.toEqual({ charged: true, counter: "trial" });
    expect(JSON.stringify(updateMany.mock.calls[0])).toContain('"decrement":1');
  });
});

describe.each([
  ["a TRIAL past its end date", { subscriptionStatus: "TRIAL", trialEndsAt: at(-1) }],
  ["a TRIAL with no end date", { subscriptionStatus: "TRIAL", trialEndsAt: null }],
])("%s with no credits", (_name, plan) => {
  it("is still refused a report", async () => {
    owner(plan, 0);
    expect((await canCreateReport("owner")).allowed).toBe(false);
  });
  it("is still refused at the charge", async () => {
    owner(plan, 0);
    await expect(deductCreditsAndTrackUsage("owner")).rejects.toThrow("INSUFFICIENT_CREDITS");
  });
  it("is still refused a bulk reservation", async () => {
    owner(plan, 0);
    expect((await deductBulkCredits("owner", 2, "test")).success).toBe(false);
  });
});

describe("a refund after the owner's plan changes between charge and refund", () => {
  const refundCalls = () => updateMany.mock.calls.map((c) => JSON.stringify(c));
  const touchedMonthly = () =>
    refundCalls().some((c) => c.includes('"monthlyReportsUsed":{"decrement"'));
  const returnedCredit = () =>
    refundCalls().some((c) => c.includes('"creditsRemaining":{"increment"'));

  it("an uncharged trial report never takes back a paid monthly slot", async () => {
    owner(onTrial, 0);
    const charge = await deductCreditsAndTrackUsage("owner");
    expect(charge).toEqual({ charged: false, counter: null });
    // The owner pays before the create fails.
    owner({ subscriptionStatus: "ACTIVE", trialEndsAt: null }, 0);
    updateMany.mockClear();
    updateMany.mockResolvedValue({ count: 1 });
    await refundCreditsAndTrackUsage("owner", charge);
    expect(touchedMonthly()).toBe(false);
    expect(returnedCredit()).toBe(false);
  });

  it("a charged trial credit is returned as a credit, not as a monthly slot", async () => {
    owner(onTrial, 10);
    updateMany.mockResolvedValue({ count: 1 });
    const charge = await deductCreditsAndTrackUsage("owner");
    expect(charge).toEqual({ charged: true, counter: "trial" });
    owner({ subscriptionStatus: "ACTIVE", trialEndsAt: null }, 9);
    updateMany.mockClear();
    await refundCreditsAndTrackUsage("owner", charge);
    expect(returnedCredit()).toBe(true);
    expect(touchedMonthly()).toBe(false);
  });

  it("a refund given no charge still follows the owner's plan, as before", async () => {
    owner({ subscriptionStatus: "ACTIVE", trialEndsAt: null }, 0);
    updateMany.mockResolvedValue({ count: 1 });
    await refundCreditsAndTrackUsage("owner");
    expect(touchedMonthly()).toBe(true);
    expect(returnedCredit()).toBe(false);
  });
});
