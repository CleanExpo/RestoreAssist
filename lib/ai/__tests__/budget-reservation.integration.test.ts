/**
 * Real-Postgres proof for the daily AI budget hold. The sibling
 * budget-reservation.test.ts and settle-once.test.ts use a pretend database, so
 * they cannot show that pg_advisory_xact_lock serialises requests, that the
 * total is read afresh after the wait, or that the JSON filter settles a hold
 * once. The wait is observed in pg_locks, never assumed from a pause.
 *
 * Runs only when DATABASE_URL is set (CI), like the other integration suites.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/prisma";
import { settleAiUsage } from "@/lib/usage/log-usage";
import { reserveWorkspaceBudget } from "../budget-guard";

const S = `ai-budget-${Date.now().toString(36)}`;
const usage = { provider: "ANTHROPIC" as const, model: "claude-sonnet-5-5", taskType: "t" };
const ids = { user: "", ws: "", other: "" };

const reserve = (workspaceId: string, estimatedCostUsd: number) =>
  reserveWorkspaceBudget({ ...usage, workspaceId, estimatedCostUsd });

const settle = (id: string, estimatedCostUsd: number) =>
  settleAiUsage(id, {
    ...usage,
    workspaceId: ids.ws,
    inputTokens: 1,
    outputTokens: 1,
    estimatedCostUsd,
    latencyMs: 1,
    success: true,
  });

const spent = async (workspaceId: string) =>
  (await prisma.aiUsageLog.aggregate({ _sum: { estimatedCostUsd: true }, where: { workspaceId } }))._sum
    .estimatedCostUsd ?? 0;

/** Only this workspace's lock: other suites may share the database. */
async function waitForLockWaiters(count: number): Promise<void> {
  await vi.waitFor(
    async () => {
      const rows = await prisma.$queryRaw<unknown[]>`
        SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
          AND objid::bigint = (hashtext(${ids.ws})::bigint & 4294967295)`;
      expect(rows).toHaveLength(count);
    },
    { timeout: 4_000, interval: 25 },
  );
}

describe.skipIf(!process.env.DATABASE_URL)("AI budget hold on a real Postgres", () => {
  beforeAll(async () => {
    ids.user = (await prisma.user.create({ data: { email: `${S}@test.local` } })).id;
    const workspace = (slug: string) =>
      prisma.workspace.create({ data: { name: slug, slug, ownerId: ids.user, aiDailyBudgetUsd: 1 } });
    ids.ws = (await workspace(S)).id;
    ids.other = (await workspace(`${S}-other`)).id;
  });

  beforeEach(async () => {
    await prisma.aiUsageLog.deleteMany({ where: { workspaceId: { in: [ids.ws, ids.other] } } });
  });

  afterAll(async () => {
    await prisma.workspace.deleteMany({ where: { id: { in: [ids.ws, ids.other] } } });
    await prisma.user.deleteMany({ where: { id: ids.user } });
  });

  it("makes waiting requests see what was held while they waited", async () => {
    let waiting: ReturnType<typeof reserve>[] = [];
    await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${ids.ws}))`;
        waiting = [reserve(ids.ws, 0.3), reserve(ids.ws, 0.3)];
        await waitForLockWaiters(2);
        // Another workspace is not held up by this one.
        expect((await reserve(ids.other, 0.3)).ok).toBe(true);
        await tx.aiUsageLog.create({
          data: {
            ...usage,
            workspaceId: ids.ws,
            inputTokens: 0,
            outputTokens: 0,
            estimatedCostUsd: 0.9,
            latencyMs: 0,
          },
        });
      },
      { timeout: 10_000 },
    );
    const results = await Promise.all(waiting);
    expect(results.map((r) => !r.ok && r.error)).toEqual([
      expect.stringMatching(/budget exceeded/i),
      expect.stringMatching(/budget exceeded/i),
    ]);
    expect(await spent(ids.ws)).toBeCloseTo(0.9);
  });

  it("never lets a burst hold more than the daily budget", async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () => reserve(ids.ws, 0.3)));
    expect(results.filter((r) => r.ok)).toHaveLength(3);
    expect(await spent(ids.ws)).toBeCloseTo(0.9);
  });

  it("replaces a hold once, even when two results arrive together", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const held = await reserve(ids.ws, 0.4);
    if (!held.ok) throw new Error(held.error);
    settle(held.reservationId, 0.02);
    settle(held.reservationId, 0.03);
    await vi.waitFor(() => expect(errors).toHaveBeenCalledTimes(1), { timeout: 4_000 });
    const first = await spent(ids.ws);
    expect([0.02, 0.03]).toContain(first);

    settle(held.reservationId, 0);
    await vi.waitFor(() => expect(errors).toHaveBeenCalledTimes(2), { timeout: 4_000 });
    expect(await spent(ids.ws)).toBe(first);
    errors.mockRestore();
  });
});
