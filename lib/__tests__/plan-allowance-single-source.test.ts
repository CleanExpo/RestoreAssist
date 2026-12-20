/**
 * RA-7714 — one report allowance, read by every surface that states or
 * enforces it.
 *
 * PRICING_CONFIG.pricing.monthly.reportLimit is the single source. This test
 * moves that one number (to 51) and proves the enforcement path follows it:
 * the Monthly Plan base limit and the fallback for an unknown plan. Before
 * RA-7714 lib/report-limits.ts carried its own literal 50, so the two could
 * drift apart with every other test still green. Grandfathered legacy plans
 * (Yearly 70, Lifetime 999) stay fixed on purpose — see report-limits.ts.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.doUnmock("@/lib/pricing");
  vi.resetModules();
});

async function loadWithAllowance(allowance: number) {
  vi.resetModules();
  vi.doMock("@/lib/pricing", async () => {
    const actual =
      await vi.importActual<typeof import("@/lib/pricing")>("@/lib/pricing");
    return {
      ...actual,
      PRICING_CONFIG: {
        ...actual.PRICING_CONFIG,
        pricing: {
          ...actual.PRICING_CONFIG.pricing,
          monthly: {
            ...actual.PRICING_CONFIG.pricing.monthly,
            reportLimit: allowance,
          },
        },
      },
    };
  });
  return import("@/lib/report-limits");
}

describe("report-credit enforcement reads the plan allowance", () => {
  it("the Monthly Plan base limit follows PRICING_CONFIG", async () => {
    const mod = await loadWithAllowance(51);
    expect(mod.resolveBaseReportLimit("Monthly Plan")).toBe(51);
  });

  it("an unknown or missing plan falls back to the same allowance", async () => {
    const mod = await loadWithAllowance(51);
    expect(mod.DEFAULT_REPORT_LIMIT).toBe(51);
    expect(mod.resolveBaseReportLimit(null)).toBe(51);
  });

  it("grandfathered legacy plans do not move with it", async () => {
    const mod = await loadWithAllowance(51);
    expect(mod.resolveBaseReportLimit("Yearly Plan")).toBe(70);
    expect(mod.resolveBaseReportLimit("Lifetime")).toBe(999);
  });
});

describe("the /pricing metadata reads the plan allowance", () => {
  it("description and Open Graph description follow PRICING_CONFIG", async () => {
    await loadWithAllowance(51);
    const { metadata } = await import("@/app/pricing/layout");
    const og = metadata.openGraph as { description?: string };
    expect(String(metadata.description)).toContain("51 inspection reports a month");
    expect(String(og.description)).toContain("51 inspection reports a month");
    expect(`${metadata.description} ${og.description}`).not.toMatch(
      /\b50 inspection reports/,
    );
  });
});

describe("the trial and the plan each state their allowance once", () => {
  // Founder ruling R1 (Phill McGurk, 21/12/2026, D-034): the trial gives 10
  // report credits and no longer shares the paid plan's 50. Each number is
  // still stated once and every reader agrees with it.
  it("trial credits and the display limit agree; the plan allowance agrees with its copy", async () => {
    const { PRICING_CONFIG } = await import("@/lib/pricing");
    const allowance = PRICING_CONFIG.pricing.monthly.reportLimit;
    expect(allowance).toBe(50);
    const trial = PRICING_CONFIG.free.trialReportCredits;
    expect(trial).toBe(10);
    expect(PRICING_CONFIG.free.reportLimit).toBe(trial);
    expect(PRICING_CONFIG.free.description).toContain(
      `${trial} inspection report credits`,
    );
    expect(PRICING_CONFIG.pricing.monthly.features[0]).toBe(
      `${allowance} inspection reports per month`,
    );
    expect(PRICING_CONFIG.pricing.monthly.amount).toBe(99);
  });
});
