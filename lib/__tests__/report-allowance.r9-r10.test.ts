/**
 * Founder rulings, Phill McGurk, 21/12/2026:
 *
 * R9.  On paid plans, reports started from the inspection form and reports
 *      created by integration imports COUNT toward the 50-a-month allowance.
 *      Enforced at the one owner, lib/report-limits.ts, atomically. At the
 *      allowance the customer gets a clear message and the upgrade / top-up
 *      path; an import stops and says which jobs were not imported.
 * R10. A report credit (trial) or monthly slot (paid) is used only when the
 *      first report is actually created, not when a job is started from the
 *      inspection form with a client. Starting a job that is then abandoned
 *      costs nothing. The job's shell report carries `reportChargePending`;
 *      the charge is taken once, by chargeDeferredReport(), when the report
 *      is first generated or written.
 *
 * Recorded as D-042 (R9) and D-043 (R10).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();
const at = (days: number) => new Date(NOW + days * DAY);

const { users, reports, getEffectiveSubscription, table } = vi.hoisted(() => {
/**
   * In-memory tables whose updateMany honours the WHERE guard the way Postgres
   * does: one row write at a time, and only if the guard still holds when the
   * write happens. Every call yields first, so concurrent callers interleave.
   */
  type Guard = Record<string, unknown>;
  function holds(row: Record<string, unknown>, where: Guard): boolean {
    for (const [k, cond] of Object.entries(where)) {
      if (k === "id") continue;
      if (k === "OR") {
        const any = (cond as Guard[]).some((c) => holds(row, c));
        if (!any) return false;
        continue;
      }
      const v = row[k] as never;
      if (cond === null) {
        if (v !== null && v !== undefined) return false;
      } else if (cond && typeof cond === "object" && !(cond instanceof Date)) {
        const c = cond as { gte?: number; lt?: number | Date };
        if (c.gte !== undefined && !((v as number) >= c.gte)) return false;
        if (c.lt !== undefined) {
          if (v === null || v === undefined) return false;
          if (!((v as number | Date) < c.lt)) return false;
        }
      } else if (v !== cond) return false;
    }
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
  const table = (rows: Map<string, Record<string, unknown>>) => ({
    findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
      await tick();
      const row = rows.get(where.id);
      return row ? { ...row } : null;
    }),
    updateMany: vi.fn(async ({ where, data }: { where: Guard & { id: string }; data: Record<string, unknown> }) => {
      await tick();
      const row = rows.get(where.id);
      if (!row || !holds(row, where)) return { count: 0 };
      apply(row, data);
      return { count: 1 };
    }),
    update: vi.fn(async () => ({})),
  });
  
  
  return {
    users: new Map<string, Record<string, unknown>>(),
    reports: new Map<string, Record<string, unknown>>(),
    getEffectiveSubscription: vi.fn(),
    table,
  };
});

vi.mock("@/lib/organization-credits", () => ({
  getOrganizationOwner: vi.fn(async () => null),
  getEffectiveSubscription,
}));
vi.mock("@/lib/trial-handling", () => ({
  checkAndUpdateTrialStatus: vi.fn(async () => false),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: table(users),
    report: table(reports),
    addonPurchase: { findMany: vi.fn(async () => []) },
  },
}));

import * as limits from "@/lib/report-limits";
import { prisma } from "@/lib/prisma";

const repoRoot = join(__dirname, "..", "..");
const read = (p: string) => readFileSync(join(repoRoot, p), "utf8");

type Owner = {
  chargeDeferredReport?: (reportId: string, userId: string, db?: unknown) => Promise<{ charged: boolean; counter?: string | null }>;
  monthlyReportLimitRefusal?: () => { allowed: false; reason: string; code: string; payRoute: string };
  reportLimitRefusalFor?: (userId: string) => Promise<{ allowed: false; reason: string; code: string; payRoute: string }>;
  MONTHLY_REPORT_LIMIT_CODE?: string;
};
const owner = limits as unknown as Owner;

function account(plan: Record<string, unknown>) {
  const row = {
    id: "owner",
    role: "ADMIN",
    managedById: null,
    subscriptionPlan: "Monthly Plan",
    addonReports: 0,
    creditsRemaining: 0,
    totalCreditsUsed: 0,
    monthlyReportsUsed: 0,
    monthlyResetDate: at(10),
    ...plan,
  };
  users.set("owner", row);
  getEffectiveSubscription.mockImplementation(async () => ({ ...row }));
  return row;
}
const paid = (used: number) =>
  account({ subscriptionStatus: "ACTIVE", trialEndsAt: null, monthlyReportsUsed: used });
const trial = (credits: number) =>
  account({ subscriptionStatus: "TRIAL", trialEndsAt: at(10), creditsRemaining: credits });
function shell(id: string, pending = true) {
  const row = { id, userId: "owner", reportChargePending: pending };
  reports.set(id, row);
  return row;
}

beforeEach(() => {
  vi.clearAllMocks();
  users.clear();
  reports.clear();
});

describe("R9 — the paid allowance holds under concurrency", () => {
  it("25 parallel creates at 48 of 50 used: exactly 2 succeed, the counter stops at 50", async () => {
    const row = paid(48);
    const results = await Promise.allSettled(
      Array.from({ length: 25 }, () => limits.deductCreditsAndTrackUsage("owner")),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(2);
    const rejected = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    expect(rejected).toHaveLength(23);
    expect(rejected.every((r) => (r.reason as Error).message === "INSUFFICIENT_CREDITS")).toBe(true);
    expect(row.monthlyReportsUsed).toBe(50);
  });
});

describe("R9 — no create path is exempt from the paid allowance", () => {
  it("the owner has no trial-only charge left (chargeTrialReport and trialOnly are gone)", () => {
    expect((limits as Record<string, unknown>).chargeTrialReport).toBeUndefined();
    expect(read("lib/report-limits.ts")).not.toMatch(/trialOnly/);
  });

  it("an integration import charges the full allowance before each report it creates", () => {
    const src = read("app/api/integrations/oauth/[provider]/jobs/route.ts");
    const create = src.indexOf("const report = await tx.report.create");
    expect(create).toBeGreaterThan(0);
    expect(src.slice(Math.max(0, create - 600), create)).toMatch(
      /deductCreditsAndTrackUsage\(\s*session\.user\.id,\s*tx\s*\)/,
    );
    expect(src).not.toMatch(/chargeTrialReport/);
  });

  it("an inspection-form report is charged on a paid plan too, once, when it is first created", async () => {
    const row = paid(10);
    shell("r1");
    await expect(owner.chargeDeferredReport!("r1", "owner")).resolves.toMatchObject({
      charged: true,
      counter: "monthly",
    });
    expect(row.monthlyReportsUsed).toBe(11);
  });
});

describe("R9 — at the allowance, a clear message and the upgrade / top-up path", () => {
  it("the owner gives one monthly-allowance refusal with a code and a pay route", () => {
    expect(typeof owner.monthlyReportLimitRefusal).toBe("function");
    const r = owner.monthlyReportLimitRefusal!();
    expect(r.allowed).toBe(false);
    expect(r.code).toBe("MONTHLY_REPORT_LIMIT");
    expect(r.payRoute).toMatch(/^\//);
    expect(r.reason).toMatch(/add-on pack/i);
  });

  it("reportLimitRefusalFor answers by plan: the trial refusal on a trial, the monthly one on a paid plan", async () => {
    trial(0);
    await expect(owner.reportLimitRefusalFor!("owner")).resolves.toMatchObject({
      code: limits.TRIAL_REPORT_LIMIT_CODE,
    });
    paid(50);
    await expect(owner.reportLimitRefusalFor!("owner")).resolves.toMatchObject({
      code: "MONTHLY_REPORT_LIMIT",
    });
  });

  it("canCreateReport at the paid allowance carries the same code and pay route", async () => {
    paid(50);
    const res = await limits.canCreateReport("owner");
    expect(res.allowed).toBe(false);
    expect(res.code).toBe("MONTHLY_REPORT_LIMIT");
    expect(res.payRoute).toBe(owner.monthlyReportLimitRefusal!().payRoute);
  });
});

describe("R10 — starting a job costs nothing; the first report is what is charged", () => {
  it("the inspection form does not charge when it starts a job with a client", () => {
    const src = read("app/api/inspections/route.ts");
    expect(src).not.toMatch(/chargeTrialReport|deductCreditsAndTrackUsage|chargeDeferredReport/);
    const shellAt = src.indexOf("const shell = await tx.report.create");
    expect(shellAt).toBeGreaterThan(0);
    expect(src.slice(shellAt, shellAt + 900)).toMatch(/reportChargePending:\s*true/);
  });

  it("an abandoned job's shell report costs nothing: no credit moves until chargeDeferredReport", () => {
    const row = trial(10);
    shell("r1");
    expect(row.creditsRemaining).toBe(10);
  });

  it("the first report on a job's shell uses one trial credit, and only once", async () => {
    const row = trial(10);
    const s = shell("r1");
    await expect(owner.chargeDeferredReport!("r1", "owner")).resolves.toMatchObject({
      charged: true,
      counter: "trial",
    });
    expect(row.creditsRemaining).toBe(9);
    expect(s.reportChargePending).toBe(false);
    await expect(owner.chargeDeferredReport!("r1", "owner")).resolves.toEqual({
      charged: false,
      counter: null,
    });
    expect(row.creditsRemaining).toBe(9);
  });

  it("a report that was never deferred (charged at create, or from before the ruling) is not charged again", async () => {
    const row = paid(10);
    shell("r2", false);
    await expect(owner.chargeDeferredReport!("r2", "owner")).resolves.toEqual({
      charged: false,
      counter: null,
    });
    expect(row.monthlyReportsUsed).toBe(10);
  });

  it("at the limit the first report is refused and the shell stays uncharged, so it can be charged later", async () => {
    trial(0);
    const s = shell("r3");
    await expect(owner.chargeDeferredReport!("r3", "owner")).rejects.toThrow("INSUFFICIENT_CREDITS");
    expect(s.reportChargePending).toBe(true);
  });

  it("10 parallel first generations of the same shell charge exactly once", async () => {
    const row = trial(10);
    shell("r4");
    const results = await Promise.all(
      Array.from({ length: 10 }, () => owner.chargeDeferredReport!("r4", "owner")),
    );
    expect(results.filter((r) => r.charged)).toHaveLength(1);
    expect(row.creditsRemaining).toBe(9);
    expect(prisma.report.updateMany).toHaveBeenCalled();
  });

  it("every route that first writes a report on a job's shell charges through the owner", () => {
    for (const p of [
      "app/api/reports/generate-inspection-report/route.ts",
      "app/api/reports/generate-enhanced/route.ts",
      "app/api/reports/[id]/route.ts",
    ]) {
      expect(read(p), p).toMatch(/chargeDeferredReport\(/);
    }
  });
});
