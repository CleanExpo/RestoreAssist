import { beforeEach, describe, expect, it, vi } from "vitest";

// In-memory usage rows plus a per-workspace lock that behaves like
// pg_advisory_xact_lock: taken by $executeRaw, released when the
// transaction ends. Only code that locks BEFORE reading is serialised.
const state = vi.hoisted(() => ({
  rows: [] as Array<{ id: string; workspaceId: string; estimatedCostUsd: number; metadata: unknown }>,
  budget: 1.0,
  tail: Promise.resolve() as Promise<void>,
  failCreate: false,
}));

vi.mock("@/lib/prisma", () => {
  const tables = {
    workspace: {
      findUnique: async () => ({ aiDailyBudgetUsd: state.budget }),
    },
    aiUsageLog: {
      aggregate: async ({ where }: { where: { workspaceId: string } }) => {
        // Read now, return after a pause: an unlocked caller would act on
        // this (stale) total while another request reserves.
        const sum = state.rows
          .filter((r) => r.workspaceId === where.workspaceId)
          .reduce((n, r) => n + r.estimatedCostUsd, 0);
        await new Promise((r) => setTimeout(r, 5));
        return { _sum: { estimatedCostUsd: sum } };
      },
      create: async ({ data }: { data: { workspaceId: string; estimatedCostUsd: number; metadata: unknown } }) => {
        if (state.failCreate) throw new Error("db down");
        const row = { id: `r${state.rows.length + 1}`, ...data };
        state.rows.push(row);
        return { id: row.id };
      },
    },
  };
  return {
    prisma: {
      ...tables,
      $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
        let release: () => void = () => {};
        const tx = {
          ...tables,
          $executeRaw: async () => {
            const prev = state.tail;
            state.tail = new Promise<void>((r) => (release = r));
            await prev;
          },
        };
        try {
          return await fn(tx);
        } finally {
          release();
        }
      },
    },
  };
});

import { reserveWorkspaceBudget } from "../budget-guard";

const reserve = (estimatedCostUsd: number) =>
  reserveWorkspaceBudget({
    workspaceId: "ws_1",
    estimatedCostUsd,
    provider: "ANTHROPIC",
    model: "claude-sonnet-5-5",
    taskType: "contents_manifest",
  });

beforeEach(() => {
  state.rows = [];
  state.budget = 1.0;
  state.tail = Promise.resolve();
  state.failCreate = false;
});

describe("reserveWorkspaceBudget", () => {
  it("holds the estimate as a pending usage row and returns its id", async () => {
    const res = await reserve(0.4);
    expect(res.ok).toBe(true);
    expect(res.ok && res.reservationId).toBe("r1");
    expect(state.rows[0]).toMatchObject({
      estimatedCostUsd: 0.4,
      metadata: expect.objectContaining({ reservation: "pending", reservedUsd: 0.4 }),
    });
  });

  it("lets only one of two simultaneous requests through when both would exceed the budget", async () => {
    const [a, b] = await Promise.all([reserve(0.6), reserve(0.6)]);
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
    expect(state.rows).toHaveLength(1);
  });

  it("counts earlier reservations in today's total", async () => {
    expect((await reserve(0.7)).ok).toBe(true);
    const second = await reserve(0.4);
    expect(second.ok).toBe(false);
    expect(!second.ok && second.error).toMatch(/budget exceeded/i);
  });

  it("fails closed when the reservation can't be written", async () => {
    state.failCreate = true;
    const res = await reserve(0.1);
    expect(res.ok).toBe(false);
    expect(!res.ok && res.error).toMatch(/unavailable/);
  });
});
