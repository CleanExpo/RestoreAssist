/**
 * Trial full plan (founder ruling 30/11/2026, D-030) — bulk reservations.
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

describe("a current trial asking for more credits than it holds", () => {
  it("is charged the 2 credits it holds for a 3-report job, and succeeds", async () => {
    seed({}, 2);
    const r = await deductBulkCredits(OWNER, 3, "bulk-duplicate");
    expect(r).toEqual({ success: true, creditsRemaining: 0, charged: 2 });
    expect(store.get(OWNER)).toMatchObject({ creditsRemaining: 0, totalCreditsUsed: 2 });
  });

  it("is charged nothing at zero credits, and succeeds", async () => {
    seed({}, 0);
    const r = await deductBulkCredits(OWNER, 3, "bulk-duplicate");
    expect(r).toEqual({ success: true, creditsRemaining: 0, charged: 0 });
    expect(store.get(OWNER)).toMatchObject({ creditsRemaining: 0, totalCreditsUsed: 0 });
  });

  it("re-reads after a concurrent job spends credits, and never over-charges", async () => {
    seed({}, 2);
    let writes = 0;
    hooks.beforeUpdateMany = (row) => {
      // Write 1 is the all-or-nothing `gte` guard, which misses (2 < 3).
      // Write 2 is the first compare-and-set: another job spends one credit
      // after this job read the balance and before that write lands.
      writes += 1;
      if (writes === 2) {
        row.creditsRemaining -= 1;
        row.totalCreditsUsed += 1;
      }
    };
    const r = await deductBulkCredits(OWNER, 3, "bulk-duplicate");
    // Write 3: the stale compare-and-set missed and was tried again.
    expect(writes).toBe(3);
    expect(r).toEqual({ success: true, creditsRemaining: 0, charged: 1 });
    expect(store.get(OWNER)).toMatchObject({ creditsRemaining: 0, totalCreditsUsed: 2 });
  });

  it("two concurrent short jobs together take exactly the credits held", async () => {
    seed({}, 2);
    const [a, b] = await Promise.all([
      deductBulkCredits(OWNER, 3, "bulk-duplicate"),
      deductBulkCredits(OWNER, 3, "bulk-duplicate"),
    ]);
    expect(a.success && b.success).toBe(true);
    expect(a.charged + b.charged).toBe(2);
    expect(store.get(OWNER)).toMatchObject({ creditsRemaining: 0, totalCreditsUsed: 2 });
  });

  it("fails closed, charging nothing, when the balance keeps moving under it", async () => {
    seed({}, 2);
    hooks.beforeUpdateMany = (row) => {
      // Every write lands after another job has moved the balance again.
      row.creditsRemaining = row.creditsRemaining === 2 ? 1 : 2;
    };
    const before = { ...store.get(OWNER)! };
    const r = await deductBulkCredits(OWNER, 3, "bulk-duplicate");
    hooks.beforeUpdateMany = null;
    expect(r.success).toBe(false);
    expect(r.charged).toBe(0);
    expect(store.get(OWNER)!.totalCreditsUsed).toBe(before.totalCreditsUsed);
  });

  it("is refunded exactly what was charged", async () => {
    seed({}, 2);
    const r = await deductBulkCredits(OWNER, 3, "bulk-duplicate");
    await refundBulkCredits(OWNER, r.charged);
    expect(store.get(OWNER)).toMatchObject({ creditsRemaining: 2, totalCreditsUsed: 0 });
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
