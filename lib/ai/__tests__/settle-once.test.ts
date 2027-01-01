import { beforeEach, expect, it, vi } from "vitest";

// Just enough of the table to honour the filter the settle uses.
const db = vi.hoisted(() => ({ row: {} as Record<string, unknown> }));
vi.mock("@/lib/prisma", () => {
  const write = async ({ where, data }: { where: Record<string, unknown>; data: object }) => {
    const want = (where.metadata as { equals?: string } | undefined)?.equals;
    const has = (db.row.metadata as { reservation?: string }).reservation;
    if (want && want !== has) return { count: 0 };
    db.row = { ...db.row, ...data };
    return { count: 1 };
  };
  return { prisma: { aiUsageLog: { update: write, updateMany: write } } };
});

import { settleAiUsage } from "@/lib/usage/log-usage";

const usage = (estimatedCostUsd: number) => ({
  workspaceId: "ws_1",
  provider: "ANTHROPIC" as const,
  model: "claude-sonnet-4-6",
  taskType: "t",
  inputTokens: 1,
  outputTokens: 1,
  estimatedCostUsd,
  latencyMs: 1,
  success: true,
});
const flush = () => new Promise((r) => setTimeout(r, 10));

beforeEach(() => {
  db.row = { id: "res_1", estimatedCostUsd: 0.04, metadata: { reservation: "pending" } };
  vi.spyOn(console, "error").mockImplementation(() => {});
});

it("settles a hold once: a second settle can't erase the first cost", async () => {
  settleAiUsage("res_1", usage(0.02));
  await flush();
  settleAiUsage("res_1", usage(0));
  await flush();
  expect(db.row.estimatedCostUsd).toBe(0.02);
  expect(console.error).toHaveBeenCalledTimes(1);
});
