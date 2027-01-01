/**
 * RA-9214: a client's own server runs on its signed licence, not on the trial
 * that sign-up writes for the shared product.
 *
 * Every case uses the row a real copy holds after day 15 (EXPIRED, no credits,
 * an end date in the past) and drives the real functions; only Prisma is
 * mocked. The shared-deployment cases are the control: same row, refused.
 */
import { generateKeyPairSync, sign } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { row, prismaMock } = vi.hoisted(() => {
  const row: Record<string, unknown> = {};
  return {
    row,
    prismaMock: {
      user: {
        findUnique: vi.fn(async (): Promise<unknown> => ({ ...row })),
        findMany: vi.fn(async (): Promise<unknown[]> => []),
        update: vi.fn(async () => ({})),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      organization: { findMany: vi.fn(async () => []) },
      addonPurchase: { findMany: vi.fn(async () => []) },
      featureEntitlement: { findFirst: vi.fn(async () => null) },
    },
  };
});
vi.mock("@/lib/prisma", () => ({ prisma: prismaMock }));

import { hasPaidBasePlan } from "@/lib/billing/paid-base-plan";
import {
  hasActiveSubscription,
  mayExport,
  requireActiveSubscription,
} from "@/lib/billing/subscription-gate";
import { checkBulkCreateCredits, deductBulkCredits } from "@/lib/bulk-operations";
import { sendTrialReminders } from "@/lib/cron/trial-reminders";
import { sendWinback } from "@/lib/cron/winback";
import {
  LICENCE_PREFIX,
  resetLicenceCache,
  setLicenceStatusOptionsForTest,
} from "@/lib/licence/licence";
import {
  canCreateBulkReports,
  canCreateReport,
  deductCreditsAndTrackUsage,
  getUserReportLimits,
  incrementReportUsage,
  refundCreditsAndTrackUsage,
} from "@/lib/report-limits";
import {
  canTrialUserPerformAction,
  checkAndUpdateTrialStatus,
  getTrialStatus,
  handleExpiredTrials,
} from "@/lib/trial-handling";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const token = (() => {
  const body = Buffer.from(
    JSON.stringify({
      licenceId: "lic_test_plan",
      businessName: "Example Restorations Pty Ltd",
      seats: 3,
      expiresAt: "2027-06-30T23:59:59.000Z",
      plan: "standard",
    }),
  ).toString("base64url");
  const signed = `${LICENCE_PREFIX}.${body}`;
  return `${signed}.${sign(null, Buffer.from(signed), privateKey).toString("base64url")}`;
})();

const copy = (now: string, licence: string | undefined = token) =>
  setLicenceStatusOptionsForTest({
    selfHosted: "true",
    licence,
    publicKey,
    now: new Date(now),
  });
const PAID_UP = "2027-01-10T00:00:00Z";
const IN_GRACE = "2027-07-05T00:00:00Z";
const READ_ONLY = "2027-08-01T00:00:00Z";

beforeEach(() => {
  vi.clearAllMocks();
  resetLicenceCache();
  for (const key of Object.keys(row)) delete row[key];
  Object.assign(row, {
    id: "owner_1",
    role: "ADMIN",
    organizationId: null,
    organization: null,
    subscriptionStatus: "EXPIRED",
    subscriptionPlan: null,
    creditsRemaining: 0,
    totalCreditsUsed: 10,
    trialEndsAt: new Date("2027-01-01T00:00:00Z"),
    lifetimeAccess: false,
    addonReports: 0,
    monthlyReportsUsed: 0,
    monthlyResetDate: null,
    managedById: null,
  });
});
afterEach(() => {
  setLicenceStatusOptionsForTest(null);
  resetLicenceCache();
});

describe.each([
  ["paid up", PAID_UP],
  ["in grace", IN_GRACE],
])("a licensed copy, %s, after the hosted trial would have ended", (_name, now) => {
  beforeEach(() => copy(now));

  it.each([
    ["EXPIRED", new Date("2027-01-01T00:00:00Z")],
    ["TRIAL", new Date("2026-12-01T00:00:00Z")],
    ["CANCELED", null],
    [null, null],
  ])("creates and charges a report whatever the stored status is (%s)", async (status, ends) => {
    Object.assign(row, { subscriptionStatus: status, trialEndsAt: ends });
    expect(await canCreateReport("owner_1")).toEqual({ allowed: true });
    expect(await canCreateBulkReports("owner_1", 50)).toEqual({ allowed: true });
    expect(await deductCreditsAndTrackUsage("owner_1", undefined, { aiKeySource: "platform" })).toEqual({
      charged: false,
      counter: null,
    });
    // No credit, monthly or trial column is written.
    expect(prismaMock.user.updateMany).not.toHaveBeenCalled();
  });

  it("passes every plan gate", async () => {
    expect(await hasActiveSubscription("owner_1")).toBe(true);
    expect(await requireActiveSubscription("owner_1")).toBeNull();
    expect(await hasPaidBasePlan("owner_1")).toBe(true);
    expect((await checkBulkCreateCredits("owner_1", 50)).allowed).toBe(true);
    expect(await deductBulkCredits("owner_1", 50, "t")).toMatchObject({ success: true, charged: 0 });
    expect((await getUserReportLimits("owner_1")).hasUnlimited).toBe(true);
  });

  it("counts nothing and refunds nothing", async () => {
    await incrementReportUsage("owner_1");
    await refundCreditsAndTrackUsage("owner_1");
    expect(prismaMock.user.updateMany).not.toHaveBeenCalled();
    expect(prismaMock.user.update).not.toHaveBeenCalled();
  });
});

describe("a copy whose licence is read-only", () => {
  it.each([
    ["ended past grace", () => copy(READ_ONLY)],
    ["missing", () => copy(PAID_UP, "")],
    ["changed", () => copy(PAID_UP, `${token}x`)],
  ])("refuses new work but still exports (%s)", async (_name, set) => {
    set();
    // Even a row the client has edited to look paid for.
    Object.assign(row, { subscriptionStatus: "ACTIVE", lifetimeAccess: true, creditsRemaining: 999 });
    expect((await canCreateReport("owner_1")).allowed).toBe(false);
    expect((await canCreateBulkReports("owner_1", 1)).allowed).toBe(false);
    await expect(deductCreditsAndTrackUsage("owner_1")).rejects.toThrow("INSUFFICIENT_CREDITS");
    expect((await deductBulkCredits("owner_1", 1, "t")).success).toBe(false);
    expect(await hasActiveSubscription("owner_1")).toBe(false);
    expect(await hasPaidBasePlan("owner_1")).toBe(false);
    expect(await mayExport("owner_1")).toBe(true);
  });
});

describe("a copy never has a trial", () => {
  beforeEach(() => {
    copy(PAID_UP);
    Object.assign(row, { subscriptionStatus: "TRIAL" });
  });

  it("is never expired, counted down or emailed", async () => {
    expect(await getTrialStatus("owner_1")).toMatchObject({
      isTrialActive: false,
      hasTrialExpired: false,
      showCountdownBanner: false,
      trialEndsAt: null,
    });
    expect(await canTrialUserPerformAction("owner_1")).toEqual({ allowed: true });
    expect(await checkAndUpdateTrialStatus("owner_1")).toBe(false);
    expect(await handleExpiredTrials()).toBe(0);
    expect(prismaMock.user.updateMany).not.toHaveBeenCalled();
    expect((await sendTrialReminders()).itemsProcessed).toBe(0);
    expect((await sendWinback()).itemsProcessed).toBe(0);
    expect(prismaMock.user.findMany).not.toHaveBeenCalled();
  });
});

describe("the shared deployment is unchanged (control)", () => {
  beforeEach(() => setLicenceStatusOptionsForTest({ selfHosted: undefined }));

  it("refuses the same row everywhere, exports included", async () => {
    expect(await canCreateReport("owner_1")).toMatchObject({ allowed: false, code: "TRIAL_EXPIRED" });
    expect(await hasActiveSubscription("owner_1")).toBe(false);
    expect(await hasPaidBasePlan("owner_1")).toBe(false);
    expect(await mayExport("owner_1")).toBe(false);
    expect(await getTrialStatus("owner_1")).toMatchObject({ hasTrialExpired: true });
    expect(await handleExpiredTrials()).toBe(1);
  });

  it("still charges a trial credit", async () => {
    Object.assign(row, {
      subscriptionStatus: "TRIAL",
      creditsRemaining: 3,
      trialEndsAt: new Date(Date.now() + 86_400_000),
    });
    expect(await deductCreditsAndTrackUsage("owner_1")).toEqual({ charged: true, counter: "trial" });
  });
});
