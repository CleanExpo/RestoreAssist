/**
 * RA-9232: one test per defect kind from the 21/12 discovery sweep, against
 * the one owner of each rule. Reservation rule (lead lane, 21/12): a hold is
 * the worst case of the call; usage that cannot prove the cost is charged at
 * the hold; money is compared in whole units, never raw floats.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = { id: string; workspaceId: string; estimatedCostUsd: number; metadata: Record<string, unknown> };
const db = vi.hoisted(() => ({
  rows: [] as Row[],
  budget: 0.3,
  failUpdates: 0,
  updateCalls: 0,
}));

vi.mock("@/lib/prisma", () => {
  const tables = {
    workspace: { findUnique: async () => ({ aiDailyBudgetUsd: db.budget }) },
    aiUsageLog: {
      aggregate: async ({ where }: { where: { workspaceId: string } }) => ({
        _sum: {
          estimatedCostUsd: db.rows
            .filter((r) => r.workspaceId === where.workspaceId)
            .reduce((n, r) => n + r.estimatedCostUsd, 0),
        },
      }),
      create: async ({ data }: { data: Omit<Row, "id"> }) => {
        const row = { id: `r${db.rows.length + 1}`, ...data } as Row;
        db.rows.push(row);
        return { id: row.id };
      },
      updateMany: async ({ where, data }: { where: { id: string }; data: Partial<Row> }) => {
        db.updateCalls++;
        if (db.failUpdates > 0) {
          db.failUpdates--;
          throw new Error("connection reset");
        }
        const row = db.rows.find((r) => r.id === where.id);
        if (!row || row.metadata.reservation !== "pending") return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      },
    },
  };
  return {
    prisma: {
      ...tables,
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({ ...tables, $executeRaw: async () => 1 }),
    },
  };
});

import { reserveWorkspaceBudget } from "../budget-guard";
import { settleAiUsage } from "@/lib/usage/log-usage";
import { billedUsage, failedWithoutBilling, maxTextTokens } from "../call-cost";
import { budgetRefusalResponse } from "../budget-refusal-response";
import { providerRefusedWithoutReading } from "@/lib/sketch/server-reference-extraction";

beforeEach(() => {
  db.rows = [];
  db.budget = 0.3;
  db.failUpdates = 0;
  db.updateCalls = 0;
  vi.spyOn(console, "error").mockImplementation(() => {});
});

const reserve = (estimatedCostUsd: number) =>
  reserveWorkspaceBudget({
    workspaceId: "ws_1",
    estimatedCostUsd,
    provider: "ANTHROPIC",
    model: "claude-sonnet-4-6",
    taskType: "t",
  });

describe("kind currency-precision: money is compared in whole units", () => {
  it("allows a request for exactly the remaining budget ($0.10 then $0.20 of $0.30)", async () => {
    expect((await reserve(0.1)).ok).toBe(true);
    const second = await reserve(0.2);
    expect(second.ok).toBe(true);
  });

  it("still refuses one unit over the cap", async () => {
    expect((await reserve(0.1)).ok).toBe(true);
    expect((await reserve(0.2 + 1e-6)).ok).toBe(false);
  });

  it.each([NaN, -1, -Infinity, Infinity])("refuses an invalid hold of %s and writes no row", async (bad) => {
    const result = await reserve(bad);
    expect(result.ok).toBe(false);
    expect(db.rows).toHaveLength(0);
  });
});

describe("kind invalid-usage: one validator for provider usage", () => {
  it.each([
    ["missing", undefined],
    ["empty", {}],
    ["negative input", { input_tokens: -500, output_tokens: 2 }],
    ["fractional", { input_tokens: 1.5, output_tokens: 2 }],
    ["no input at all", { input_tokens: 0, output_tokens: 0 }],
    ["string counts", { input_tokens: "10", output_tokens: "2" }],
  ])("rejects %s usage", (_name, raw) => {
    expect(billedUsage(raw)).toBeNull();
  });

  it("accepts both provider and normalised spellings", () => {
    expect(billedUsage({ input_tokens: 10, output_tokens: 0 })).toEqual({ inputTokens: 10, outputTokens: 0 });
    expect(billedUsage({ inputTokens: 7, outputTokens: 3 })).toEqual({ inputTokens: 7, outputTokens: 3 });
  });
});

describe("kind insufficient-hold: text is held at its worst case, not the average", () => {
  it("bounds a token-dense prompt (\"1 \" x 3000 counted 3200 tokens at the provider)", () => {
    expect(maxTextTokens("1 ".repeat(3000))).toBeGreaterThanOrEqual(3200);
  });

  it("counts multi-byte text by its bytes", () => {
    expect(maxTextTokens("\u{1F600}".repeat(100))).toBeGreaterThanOrEqual(400);
  });
});

describe("kind lost-settlement: a transient write failure is retried", () => {
  it("settles after one failed write instead of leaving the hold pending", async () => {
    const r = await reserve(0.04);
    if (!r.ok) throw new Error("reserve failed");
    db.failUpdates = 1;
    await settleAiUsage(r.reservationId, {
      workspaceId: "ws_1",
      provider: "ANTHROPIC",
      model: "claude-sonnet-4-6",
      taskType: "t",
      inputTokens: 0,
      outputTokens: 0,
      estimatedCostUsd: 0,
      latencyMs: 1,
      success: false,
    });
    expect(db.updateCalls).toBe(2);
    expect(db.rows[0].estimatedCostUsd).toBe(0);
    expect(db.rows[0].metadata.reservation).toBe("settled");
  });

  it("never settles a hold to an invalid amount", async () => {
    const r = await reserve(0.04);
    if (!r.ok) throw new Error("reserve failed");
    await settleAiUsage(r.reservationId, {
      workspaceId: "ws_1",
      provider: "ANTHROPIC",
      model: "claude-sonnet-4-6",
      taskType: "t",
      inputTokens: -500,
      outputTokens: 2,
      estimatedCostUsd: -0.00147,
      latencyMs: 1,
      success: true,
    });
    expect(db.rows[0].estimatedCostUsd).toBe(0.04);
  });
});

describe("kind idempotent-budget-refusal-replay: a spent-budget 429 is never replayed", () => {
  it("marks the over-budget 429 no-cache", () => {
    const res = budgetRefusalResponse({
      ok: false,
      reason: "over_budget",
      error: "spent",
      budgetUsd: 1,
      spentTodayUsd: 1,
      remainingUsd: 0,
    });
    expect(res.status).toBe(429);
    expect(res.headers.get("X-RestoreAssist-Idempotency-No-Cache")).toBe("true");
  });
});

describe("kind lost-refusal-status: the unbilled status survives the service layer", () => {
  it("frees a reference read refused with HTTP 413 inside API_ERROR", () => {
    expect(providerRefusedWithoutReading({ reason: "API_ERROR", cause: { status: 413 } })).toBe(true);
    expect(providerRefusedWithoutReading({ reason: "API_ERROR", cause: { status: 500 } })).toBe(false);
    expect(providerRefusedWithoutReading({ reason: "API_ERROR" })).toBe(false);
  });

  it("reads a carried unbilled disposition when the cause was dropped", () => {
    expect(failedWithoutBilling({ reason: "API_ERROR", unbilled: true })).toBe(true);
    expect(failedWithoutBilling({ reason: "API_ERROR", unbilled: false })).toBe(false);
  });
});
