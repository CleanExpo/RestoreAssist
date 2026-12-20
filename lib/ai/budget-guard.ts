/**
 * AI org-spend budget guard — RA-1707 / P0-2.
 *
 * Workspace-scoped daily ceiling for AI spend. Sums today's
 * AiUsageLog.estimatedCostUsd (records written by lib/usage/log-usage.ts
 * after every AI call) and rejects requests that would tip the workspace
 * over its budget.
 *
 * Failed calls count too (RA-8573). A call that fails after the provider has
 * charged for it (a reply that could not be parsed, an empty read) is logged
 * with success=false and its token cost. Summing only successful rows let
 * repeated failed reads run past the cap. A failure that cost nothing is
 * logged at $0, so counting every row adds nothing for it.
 *
 * Without this, one bad workflow loop in a pilot org = $500/day bleed
 * across the AI surface (Vision import, forensic PDF, synopsis,
 * client-summary). Per-endpoint rate-limits already exist; this is the
 * cross-endpoint cap.
 *
 * Pricing: caller supplies a pre-call cost estimate. Use
 * `estimateCostUsd()` from lib/usage/log-usage.ts for token-based costs,
 * or pass a flat per-call estimate for image / vision routes (Vision
 * runs ~$0.005-0.01 per image at sonnet-4-x pricing).
 *
 * Defaults: AI_DEFAULT_DAILY_BUDGET_USD env (fallback 50.0) when the
 * workspace row has no per-org override. checkWorkspaceBudget never
 * throws, but it FAILS CLOSED: on any datastore error (workspace lookup
 * or usage aggregate) it returns ok:false and treats the workspace as
 * at-cap (spentTodayUsd = budgetUsd, remainingUsd = 0). A spend guard
 * that stops enforcing the moment the DB hiccups is worse than useless —
 * a DB blip must not become a window for uncapped spend. The underlying
 * error is surfaced via Vercel runtime logs.
 */

import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import type { AiProvider } from "@/lib/usage/log-usage";

const DEFAULT_DAILY_BUDGET_USD = 50;

export interface CheckWorkspaceBudgetArgs {
  workspaceId: string;
  /** Pre-call cost estimate in USD for the request the caller is about to make. */
  estimatedCostUsd: number;
  /** Optional override: explicit daily ceiling. Falls back to workspace row → env default. */
  budgetOverrideUsd?: number;
}

export type BudgetRefusalReason = "over_budget" | "check_unavailable";

export type BudgetCheckResult =
  | {
      ok: true;
      budgetUsd: number;
      spentTodayUsd: number;
      remainingUsd: number;
    }
  | {
      ok: false;
      /**
       * over_budget: today's spend plus this request passes the cap.
       * check_unavailable: the datastore could not be read, so the request is
       * blocked (fail closed) and the budget figures below are not real spend.
       */
      reason: BudgetRefusalReason;
      error: string;
      budgetUsd: number;
      spentTodayUsd: number;
      remainingUsd: number;
    };

/**
 * Thrown by the central AI dispatch chokepoint when a request must be blocked
 * on cost grounds. Carries the budget numbers so callers can surface a precise
 * message, and a machine-readable `reason`.
 */
export class BudgetExceededError extends Error {
  readonly budgetUsd: number;
  readonly spentTodayUsd: number;
  readonly remainingUsd: number;
  readonly estimatedCostUsd?: number;
  readonly reason: "over_budget" | "check_unavailable" | "per_call_cap";

  constructor(args: {
    message: string;
    budgetUsd: number;
    spentTodayUsd: number;
    remainingUsd: number;
    estimatedCostUsd?: number;
    reason: "over_budget" | "check_unavailable" | "per_call_cap";
  }) {
    super(args.message);
    this.name = "BudgetExceededError";
    this.budgetUsd = args.budgetUsd;
    this.spentTodayUsd = args.spentTodayUsd;
    this.remainingUsd = args.remainingUsd;
    this.estimatedCostUsd = args.estimatedCostUsd;
    this.reason = args.reason;
  }
}

type BudgetDb = Pick<typeof prisma, "workspace" | "aiUsageLog">;

/** Read-only budget check. Prefer reserveWorkspaceBudget before an AI call. */
export async function checkWorkspaceBudget(
  args: CheckWorkspaceBudgetArgs,
): Promise<BudgetCheckResult> {
  return evaluateWorkspaceBudget(prisma, args);
}

async function evaluateWorkspaceBudget(
  db: BudgetDb,
  args: CheckWorkspaceBudgetArgs,
): Promise<BudgetCheckResult> {
  // An estimate that is not a finite number is a caller fault: refuse it (fail
  // closed) rather than pass it or write a non-numeric hold. A negative one is
  // read as no cost here; reserveWorkspaceBudget refuses it before any hold.
  if (typeof args.estimatedCostUsd !== "number" || !Number.isFinite(args.estimatedCostUsd)) {
    console.error("[ai.budget-guard] invalid estimate refused", args.estimatedCostUsd);
    const envBudget = parseEnvBudget();
    return {
      ok: false,
      reason: "check_unavailable",
      error: UNAVAILABLE,
      budgetUsd: envBudget,
      spentTodayUsd: envBudget,
      remainingUsd: 0,
    };
  }
  // Read budget — caller override wins, then per-workspace, then env default.
  let budgetUsd: number;
  if (
    typeof args.budgetOverrideUsd === "number" &&
    args.budgetOverrideUsd >= 0
  ) {
    budgetUsd = args.budgetOverrideUsd;
  } else {
    let workspaceBudget: number | null = null;
    try {
      const ws = await db.workspace.findUnique({
        where: { id: args.workspaceId },
        select: { aiDailyBudgetUsd: true },
      });
      workspaceBudget = ws?.aiDailyBudgetUsd ?? null;
    } catch (err) {
      console.error("[ai.budget-guard] workspace lookup failed", err);
      // Fail closed: if the budget can't be read, block the call rather than
      // grant uncapped spend. Treat the workspace as at-cap.
      const envBudget = parseEnvBudget();
      return {
        ok: false,
        reason: "check_unavailable",
        error:
          "AI budget check unavailable (datastore error); request blocked to prevent uncapped spend",
        budgetUsd: envBudget,
        spentTodayUsd: envBudget,
        remainingUsd: 0,
      };
    }
    budgetUsd = workspaceBudget ?? parseEnvBudget();
  }

  // Sum today's logged costs scoped to this workspace.
  const startOfDay = startOfTodayUTC();
  let spentTodayUsd = 0;
  try {
    const aggregate = await db.aiUsageLog.aggregate({
      _sum: { estimatedCostUsd: true },
      where: {
        workspaceId: args.workspaceId,
        createdAt: { gte: startOfDay },
        // No `success` filter: a charged failure spends the cap (RA-8573).
      },
    });
    spentTodayUsd = aggregate._sum.estimatedCostUsd ?? 0;
    if (!isValidUsdAmount(spentTodayUsd)) throw new Error(`unusable spend total ${spentTodayUsd}`);
  } catch (err) {
    console.error("[ai.budget-guard] usage aggregate failed", err);
    // Fail closed: without today's spend total the guard can't prove the
    // request stays under budget. Block it and treat the workspace as at-cap.
    return {
      ok: false,
      reason: "check_unavailable",
      error:
        "AI budget check unavailable (datastore error); request blocked to prevent uncapped spend",
      budgetUsd,
      spentTodayUsd: budgetUsd,
      remainingUsd: 0,
    };
  }

  // Compared in whole nano-dollars, never raw floats: 0.10 + 0.20 > 0.30 in
  // floating point, which refused a request for exactly what was left.
  const budgetUnits = toUsdUnits(budgetUsd);
  const spentUnits = toUsdUnits(spentTodayUsd);
  const remainingUsd = fromUsdUnits(Math.max(0, budgetUnits - spentUnits));

  if (spentUnits + toUsdUnits(Math.max(0, args.estimatedCostUsd)) > budgetUnits) {
    return {
      ok: false,
      reason: "over_budget",
      error: `Workspace AI budget exceeded: spent $${spentTodayUsd.toFixed(2)} today, this request adds $${args.estimatedCostUsd.toFixed(2)}, daily cap is $${budgetUsd.toFixed(2)}. Resets at 00:00 UTC.`,
      budgetUsd,
      spentTodayUsd,
      remainingUsd,
    };
  }

  return {
    ok: true,
    budgetUsd,
    spentTodayUsd,
    remainingUsd,
  };
}

// ─── Reservations ────────────────────────────────────────────────────────────

export interface ReserveWorkspaceBudgetArgs extends CheckWorkspaceBudgetArgs {
  provider: AiProvider;
  model: string;
  taskType: string;
  memberId?: string;
  metadata?: Record<string, unknown>;
}

export type ReserveWorkspaceBudgetResult =
  | (Extract<BudgetCheckResult, { ok: true }> & { reservationId: string })
  | Extract<BudgetCheckResult, { ok: false }>;

const UNAVAILABLE =
  "AI budget check unavailable (datastore error); request blocked to prevent uncapped spend";

/**
 * Check the daily budget AND reserve the estimated cost in one step.
 *
 * Runs under a per-workspace transaction lock, so two requests arriving
 * together can't both pass the same check: the second waits, then sees the
 * first one's reservation in today's total. The reservation is a usage row at
 * the estimated cost; settleAiUsage() replaces it with the real figures after
 * the call. If settling never happens (crash, failed write), the estimate
 * stays counted: the cap errs on the side of overcounting, never
 * undercounting.
 */
export async function reserveWorkspaceBudget(
  args: ReserveWorkspaceBudgetArgs,
): Promise<ReserveWorkspaceBudgetResult> {
  // A hold is written as money: never a negative, NaN or infinite amount.
  if (!isValidUsdAmount(args.estimatedCostUsd)) {
    console.error("[ai.budget-guard] invalid hold refused", args.estimatedCostUsd);
    const envBudget = parseEnvBudget();
    return {
      ok: false,
      reason: "check_unavailable",
      error: UNAVAILABLE,
      budgetUsd: envBudget,
      spentTodayUsd: envBudget,
      remainingUsd: 0,
    };
  }
  try {
    return await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${args.workspaceId}))`;
      const result = await evaluateWorkspaceBudget(tx, args);
      if (!result.ok) return result;
      const row = await tx.aiUsageLog.create({
        data: {
          // Stamped now, after the lock: a default would use the
          // transaction's start time, which can fall in the previous UTC day
          // when the lock wait crosses midnight.
          createdAt: new Date(),
          workspaceId: args.workspaceId,
          memberId: args.memberId ?? null,
          provider: args.provider,
          model: args.model,
          taskType: args.taskType,
          inputTokens: 0,
          outputTokens: 0,
          estimatedCostUsd: args.estimatedCostUsd,
          latencyMs: 0,
          success: true,
          metadata: {
            ...(args.metadata ?? {}),
            reservation: "pending",
            reservedUsd: args.estimatedCostUsd,
          } as Prisma.InputJsonValue,
        },
        select: { id: true },
      });
      return { ...result, reservationId: row.id };
    });
  } catch (err) {
    console.error("[ai.budget-guard] reservation failed", err);
    const envBudget = parseEnvBudget();
    return {
      ok: false,
      reason: "check_unavailable",
      error: UNAVAILABLE,
      budgetUsd: envBudget,
      spentTodayUsd: envBudget,
      remainingUsd: 0,
    };
  }
}

// ─── money ───────────────────────────────────────────────────────────────────

/**
 * Whole nano-dollars: fine enough for the cheapest configured rate ($0.01 per
 * million tokens is 10 units a token) and exact as an integer up to $9M.
 */
const USD_UNITS = 1_000_000_000;

/** A finite amount of money that is not negative. */
export function isValidUsdAmount(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** USD to whole units for comparison; invalid amounts count as nothing spent. */
export function toUsdUnits(usd: number): number {
  return isValidUsdAmount(usd) ? Math.round(usd * USD_UNITS) : 0;
}

function fromUsdUnits(units: number): number {
  return units / USD_UNITS;
}

// ─── helpers ─────────────────────────────────────────────────────────────────

function parseEnvBudget(): number {
  const raw = process.env.AI_DEFAULT_DAILY_BUDGET_USD?.trim();
  if (!raw) return DEFAULT_DAILY_BUDGET_USD;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_DAILY_BUDGET_USD;
}

function startOfTodayUTC(): Date {
  const now = new Date();
  return new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      0,
      0,
      0,
      0,
    ),
  );
}

// Exposed for tests + admin tooling.
export const __BUDGET_GUARD_INTERNAL = {
  parseEnvBudget,
  startOfTodayUTC,
  DEFAULT_DAILY_BUDGET_USD,
};
