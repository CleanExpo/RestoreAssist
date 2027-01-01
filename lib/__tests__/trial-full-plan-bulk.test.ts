/**
 * Trial bulk reservations. Founder ruling R6 (21/12/2026) overrules the trial
 * full plan (D-030) here: the history below is kept for context.
 *
 * A business on a current trial is never refused for running short of report
 * credits, but the credits it does hold still count down. A bulk job that asks
 * for more credits than remain is charged exactly what remains, atomically
 * (compare-and-set on the observed balance, never read-then-write), and the
 * bulk-duplicate route refunds exactly that charge when its create fails.
 * An ended or dateless trial keeps the all-or-nothing refusal.
 *
 * The store below models Postgres `updateMany` WHERE semantics for both the
 * `gte` guard and the equality compare-and-set, so a CAS against a stale
 * balance genuinely misses.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-11-30T00:00:00Z").getTime();
const at = (days: number) => new Date(NOW + days * DAY);

type Row = {
  creditsRemaining: number;
  totalCreditsUsed: number;
  subscriptionStatus: string;
  trialEndsAt: Date | null;
};

const { store, hooks } = vi.hoisted(() => ({
  store: new Map<string, Row>(),
  // Runs before each updateMany is applied; lets a test model a concurrent job
  // spending credits between this job's read and its write.
  hooks: { beforeUpdateMany: null as null | ((row: Row) => void) },
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: {
      updateMany: vi.fn(
        async (args: {
          where: { id: string; creditsRemaining?: number | { gte: number } };
          data: {
            creditsRemaining?: { decrement?: number; increment?: number };
            totalCreditsUsed?: { increment?: number; decrement?: number };
          };
        }) => {
          const row = store.get(args.where.id);
          if (!row) return { count: 0 };
          hooks.beforeUpdateMany?.(row);
          const guard = args.where.creditsRemaining;
          if (typeof guard === "number" && row.creditsRemaining !== guard) {
            return { count: 0 };
          }
          if (
            guard !== undefined &&
            typeof guard === "object" &&
            row.creditsRemaining < guard.gte
          ) {
            return { count: 0 };
          }
          row.creditsRemaining -= args.data.creditsRemaining?.decrement ?? 0;
          row.creditsRemaining += args.data.creditsRemaining?.increment ?? 0;
          row.totalCreditsUsed += args.data.totalCreditsUsed?.increment ?? 0;
          row.totalCreditsUsed -= args.data.totalCreditsUsed?.decrement ?? 0;
          return { count: 1 };
        },
      ),
      findUnique: vi.fn(async (args: { where: { id: string } }) => {
        const row = store.get(args.where.id);
        return row ? { ...row } : null;
      }),
      update: vi.fn(
        async (args: {
          where: { id: string };
          data: {
            creditsRemaining?: { increment?: number };
            totalCreditsUsed?: { decrement?: number };
          };
        }) => {
          const row = store.get(args.where.id)!;
          row.creditsRemaining += args.data.creditsRemaining?.increment ?? 0;
          row.totalCreditsUsed -= args.data.totalCreditsUsed?.decrement ?? 0;
          return { ...row };
        },
      ),
    },
  },
}));

vi.mock("@/lib/organization-credits", () => ({
  getOrganizationOwner: async () => null,
  getEffectiveSubscription: async () => null,
}));

import { deductBulkCredits, refundBulkCredits } from "@/lib/bulk-operations";

const OWNER = "owner-1";

function seed(plan: Partial<Row>, credits: number) {
  store.set(OWNER, {
    creditsRemaining: credits,
    totalCreditsUsed: 0,
    subscriptionStatus: "TRIAL",
    trialEndsAt: at(20),
    ...plan,
  });
}

beforeEach(() => {
  store.clear();
  hooks.beforeUpdateMany = null;
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

// Founder ruling R6 (21/12/2026) overrules the trial full plan's partial
// charge: a current trial is held to all-or-nothing like every other plan.
// The cases below assert the overruled partial charge is gone.
describe("a current trial asking for more credits than it holds (R6: all or nothing)", () => {
  it("is refused, and charged nothing, for a 3-report job on 2 credits", async () => {
    seed({}, 2);
    const r = await deductBulkCredits(OWNER, 3, "bulk-duplicate");
    expect(r).toEqual({ success: false, creditsRemaining: 2, charged: 0 });
    expect(store.get(OWNER)).toMatchObject({ creditsRemaining: 2, totalCreditsUsed: 0 });
  });

  it("is refused at zero credits", async () => {
    seed({}, 0);
    const r = await deductBulkCredits(OWNER, 3, "bulk-duplicate");
    expect(r).toEqual({ success: false, creditsRemaining: 0, charged: 0 });
    expect(store.get(OWNER)).toMatchObject({ creditsRemaining: 0, totalCreditsUsed: 0 });
  });

  it("two concurrent jobs that each fit: only the ones the balance covers succeed", async () => {
    seed({}, 4);
    const [a, b] = await Promise.all([
      deductBulkCredits(OWNER, 3, "bulk-duplicate"),
      deductBulkCredits(OWNER, 3, "bulk-duplicate"),
    ]);
    expect([a.success, b.success].filter(Boolean)).toHaveLength(1);
    expect(a.charged + b.charged).toBe(3);
    expect(store.get(OWNER)).toMatchObject({ creditsRemaining: 1, totalCreditsUsed: 3 });
  });

  it("a job the balance covers is charged in full and refunded in full", async () => {
    seed({}, 3);
    const r = await deductBulkCredits(OWNER, 3, "bulk-duplicate");
    expect(r).toMatchObject({ success: true, charged: 3 });
    await refundBulkCredits(OWNER, r.charged);
    expect(store.get(OWNER)).toMatchObject({ creditsRemaining: 3, totalCreditsUsed: 0 });
  });
});

describe.each([
  ["a TRIAL past its end date", { trialEndsAt: at(-1) }],
  ["a TRIAL with no end date", { trialEndsAt: null }],
  ["a cancelled plan", { subscriptionStatus: "CANCELED", trialEndsAt: null }],
])("%s asking for more credits than it holds", (_name, plan) => {
  it("is refused and charged nothing", async () => {
    seed(plan, 2);
    const r = await deductBulkCredits(OWNER, 3, "bulk-duplicate");
    expect(r).toMatchObject({ success: false, charged: 0 });
    expect(store.get(OWNER)).toMatchObject({ creditsRemaining: 2, totalCreditsUsed: 0 });
  });
});
