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

import { prisma } from "@/lib/prisma";

const DEFAULT_DAILY_BUDGET_USD = 50;

export interface CheckWorkspaceBudgetArgs {
  workspaceId: string;
  /** Pre-call cost estimate in USD for the request the caller is about to make. */
  estimatedCostUsd: number;
  /** Optional override: explicit daily ceiling. Falls back to workspace row → env default. */
  budgetOverrideUsd?: number;
}

export type BudgetCheckResult =
  | {
      ok: true;
      budgetUsd: number;
      spentTodayUsd: number;
      remainingUsd: number;
    }
  | {
      ok: false;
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

export async function checkWorkspaceBudget(
  args: CheckWorkspaceBudgetArgs,
): Promise<BudgetCheckResult> {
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
      const ws = await prisma.workspace.findUnique({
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
    const aggregate = await prisma.aiUsageLog.aggregate({
      _sum: { estimatedCostUsd: true },
      where: {
        workspaceId: args.workspaceId,
        createdAt: { gte: startOfDay },
        // No `success` filter: a charged failure spends the cap (RA-8573).
      },
    });
    spentTodayUsd = aggregate._sum.estimatedCostUsd ?? 0;
  } catch (err) {
    console.error("[ai.budget-guard] usage aggregate failed", err);
    // Fail closed: without today's spend total the guard can't prove the
    // request stays under budget. Block it and treat the workspace as at-cap.
    return {
      ok: false,
      error:
        "AI budget check unavailable (datastore error); request blocked to prevent uncapped spend",
      budgetUsd,
      spentTodayUsd: budgetUsd,
      remainingUsd: 0,
    };
  }

  const projectedSpend = spentTodayUsd + Math.max(0, args.estimatedCostUsd);
  const remainingUsd = Math.max(0, budgetUsd - spentTodayUsd);

  if (projectedSpend > budgetUsd) {
    return {
      ok: false,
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
