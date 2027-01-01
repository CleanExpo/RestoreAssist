/**
 * Founder ruling R6, Phill McGurk, 21/12/2026: the free trial is a hard limit
 * of 10 reports, whatever AI key is used. A trial account cannot create an
 * 11th report, even on its own key. Overrides the 30/11/2026 "full plan"
 * behaviour (D-030) for trial report credits only; paid plans are unchanged.
 *
 * The limit is the owner's trial credit counter (10 for new sign-ups, R1),
 * charged by one owner, lib/report-limits.ts. Every path that creates a
 * report goes through it, atomically (guarded updateMany, never
 * read-then-write).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();
const at = (days: number) => new Date(NOW + days * DAY);

const { users, getEffectiveSubscription } = vi.hoisted(() => ({
  users: new Map<string, Record<string, unknown>>(),
  getEffectiveSubscription: vi.fn(),
}));

/**
 * An in-memory user table whose updateMany honours the WHERE guard the way
 * Postgres does: one row write at a time, and only if the guard still holds.
 * Every call yields to the event loop first, so concurrent callers interleave.
 */
type Where = {
  id: string;
  creditsRemaining?: number | { gte?: number };
  monthlyReportsUsed?: { lt?: number };
};
function guardHolds(row: Record<string, unknown>, where: Where): boolean {
  const c = where.creditsRemaining;
  const credits = row.creditsRemaining as number;
  if (typeof c === "number" && credits !== c) return false;
  if (c && typeof c === "object" && c.gte !== undefined && !(credits >= c.gte))
    return false;
  return true;
}
function apply(row: Record<string, unknown>, data: Record<string, unknown>) {
  for (const [k, v] of Object.entries(data)) {
    if (v && typeof v === "object" && "decrement" in v)
      row[k] = (row[k] as number) - (v as { decrement: number }).decrement;
    else if (v && typeof v === "object" && "increment" in v)
      row[k] = (row[k] as number) + (v as { increment: number }).increment;
    else row[k] = v;
  }
}
const tick = () => new Promise((r) => setTimeout(r, 0));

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
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        await tick();
        const row = users.get(where.id);
        return row ? { ...row } : null;
      }),
      updateMany: vi.fn(
        async ({ where, data }: { where: Where; data: Record<string, unknown> }) => {
          await tick();
          const row = users.get(where.id);
          if (!row || !guardHolds(row, where)) return { count: 0 };
          apply(row, data);
          return { count: 1 };
        },
      ),
      update: vi.fn(async () => ({})),
    },
    addonPurchase: { findMany: vi.fn(async () => []) },
  },
}));

import * as limits from "@/lib/report-limits";
import { deductBulkCredits } from "@/lib/bulk-operations";
import { PRICING_CONFIG } from "@/lib/pricing";

const repoRoot = join(__dirname, "..", "..");
const read = (p: string) => readFileSync(join(repoRoot, p), "utf8");

function owner(plan: Record<string, unknown>, credits: number) {
  const row = {
    id: "owner",
    role: "ADMIN",
    managedById: null,
    subscriptionPlan: null,
    addonReports: 0,
    creditsRemaining: credits,
    totalCreditsUsed: 0,
    monthlyReportsUsed: 0,
    monthlyResetDate: null,
    ...plan,
  };
  users.set("owner", row);
  getEffectiveSubscription.mockImplementation(async () => ({ ...row }));
  return row;
}
const onTrial = { subscriptionStatus: "TRIAL", trialEndsAt: at(10) };

type ChargeTrialReport = (
  creatorUserId: string,
  db?: unknown,
) => Promise<{ charged: boolean; counter?: string | null }>;
const chargeTrialReport = (limits as unknown as { chargeTrialReport?: ChargeTrialReport })
  .chargeTrialReport;

beforeEach(() => {
  vi.clearAllMocks();
  users.clear();
});

describe("R6 — a current trial with its 10 reports used", () => {
  it("the trial grants 10 reports", () => {
    expect(PRICING_CONFIG.free.trialReportCredits).toBe(10);
  });

  it("is refused an 11th report, with the upgrade path", async () => {
    owner(onTrial, 0);
    const r = await limits.canCreateReport("owner");
    expect(r.allowed).toBe(false);
    expect(r.code).toBe("TRIAL_REPORT_LIMIT");
    expect(r.reason).toContain("10 reports");
    expect(r.payRoute).toBeTruthy();
  });

  it("is refused in bulk", async () => {
    owner(onTrial, 2);
    expect((await limits.canCreateBulkReports("owner", 3)).allowed).toBe(false);
  });

  it.each([["byok"], [undefined]] as const)(
    "is refused at the charge on its own key (aiKeySource %s)",
    async (aiKeySource) => {
      owner(onTrial, 0);
      await expect(
        limits.deductCreditsAndTrackUsage("owner", undefined, aiKeySource ? { aiKeySource } : {}),
      ).rejects.toThrow("INSUFFICIENT_CREDITS");
    },
  );

  it("is refused a bulk reservation that the balance cannot cover, and nothing is charged", async () => {
    const row = owner(onTrial, 2);
    const r = await deductBulkCredits("owner", 3, "test");
    expect(r).toMatchObject({ success: false, charged: 0 });
    expect(row.creditsRemaining).toBe(2);
  });
});

describe("R6 — the limit holds under concurrency", () => {
  it("25 concurrent creates on 10 credits: exactly 10 charged, never below zero", async () => {
    const row = owner(onTrial, 10);
    const results = await Promise.allSettled(
      Array.from({ length: 25 }, () =>
        limits.deductCreditsAndTrackUsage("owner", undefined, { aiKeySource: "byok" }),
      ),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(10);
    expect(results.filter((r) => r.status === "rejected")).toHaveLength(15);
    expect(row.creditsRemaining).toBe(0);
    expect(row.totalCreditsUsed).toBe(10);
  });

  it("concurrent bulk reservations never over-issue", async () => {
    const row = owner(onTrial, 10);
    const results = await Promise.all(
      Array.from({ length: 6 }, () => deductBulkCredits("owner", 3, "test")),
    );
    const charged = results.reduce((s, r) => s + r.charged, 0);
    expect(charged).toBeLessThanOrEqual(10);
    expect(row.creditsRemaining).toBe(10 - charged);
    expect(row.creditsRemaining).toBeGreaterThanOrEqual(0);
  });
});

describe("R6 — chargeTrialReport, for create paths that do not charge a paid plan", () => {
  it("exists in the one owner", () => {
    expect(typeof chargeTrialReport).toBe("function");
  });

  it("charges a trial one credit", async () => {
    const row = owner(onTrial, 3);
    await expect(chargeTrialReport!("owner")).resolves.toMatchObject({
      charged: true,
      counter: "trial",
    });
    expect(row.creditsRemaining).toBe(2);
  });

  it("refuses a trial with no credits left", async () => {
    owner(onTrial, 0);
    await expect(chargeTrialReport!("owner")).rejects.toThrow("INSUFFICIENT_CREDITS");
  });

  it("leaves a paid plan untouched", async () => {
    const row = owner({ subscriptionStatus: "ACTIVE", trialEndsAt: null }, 0);
    await expect(chargeTrialReport!("owner")).resolves.toEqual({
      charged: false,
      counter: null,
    });
    expect(row.monthlyReportsUsed).toBe(0);
  });
});

describe("R6 — every path that creates a report is held to the limit", () => {
  it("a new job's report (inspection with a client) is charged inside its transaction", () => {
    const src = read("app/api/inspections/route.ts");
    const shell = src.indexOf("const shell = await tx.report.create");
    expect(shell).toBeGreaterThan(0);
    const before = src.slice(Math.max(0, shell - 600), shell);
    expect(before).toMatch(/chargeTrialReport\(\s*userId,\s*tx\s*\)/);
  });

  it("a report imported from an integration job is charged in the transaction that saves it", () => {
    const src = read("app/api/integrations/oauth/[provider]/jobs/route.ts");
    const create = src.indexOf("const report = await tx.report.create");
    expect(create).toBeGreaterThan(0);
    // One transaction, so a create that fails takes the charge back with it.
    expect(src.slice(Math.max(0, create - 600), create)).toMatch(
      /deductCreditsAndTrackUsage\(session\.user\.id, tx\)/,
    );
  });

  it("no create path keeps the trial full-plan credit bypass", () => {
    for (const p of ["lib/report-limits.ts", "lib/bulk-operations.ts"]) {
      expect(read(p), p).not.toMatch(/hasTrialFullPlan\(/);
    }
  });
});
