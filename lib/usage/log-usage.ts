/**
 * RA-414: AI Usage Logging — Fire-and-Forget Async Wrapper
 *
 * Logs every AI call to AiUsageLog without adding latency to user-facing requests.
 * Uses setImmediate to defer the DB write to the next event loop tick.
 *
 * Usage:
 *   const result = await byokDispatch(input);
 *   logAiUsage({
 *     workspaceId: ws.id,
 *     provider: 'ANTHROPIC',
 *     model: 'claude-opus-4-5',
 *     taskType: 's500_report',
 *     inputTokens: result.usage.input_tokens,
 *     outputTokens: result.usage.output_tokens,
 *     estimatedCostUsd: result.estimatedCostUsd,
 *     latencyMs: elapsed,
 *     success: true,
 *   });
 */

import { prisma } from "../prisma";

import type { AiProvider } from "./model-pricing";

export type { AiProvider, ModelPricing } from "./model-pricing";
export { estimateCostUsd, estimateModelCostUsd, modelRates, providerForModel } from "./model-pricing";

export interface AiUsageLogInput {
  workspaceId: string;
  memberId?: string; // WorkspaceMember.id — omit for system calls
  provider: AiProvider;
  model: string;
  taskType: string;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  latencyMs: number;
  success: boolean;
  errorType?: string;
  metadata?: Record<string, unknown>;
}

/**
 * Log an AI usage event asynchronously.
 * Fire-and-forget: errors are swallowed and logged to console only.
 * This must never throw or await — callers must not block on it.
 */
export function logAiUsage(input: AiUsageLogInput): void {
  // Defer to next tick so the caller's response is not blocked
  setImmediate(() => {
    prisma.aiUsageLog
      .create({
        data: {
          workspaceId: input.workspaceId,
          memberId: input.memberId ?? null,
          provider: input.provider,
          model: input.model,
          taskType: input.taskType,
          inputTokens: input.inputTokens,
          outputTokens: input.outputTokens,
          estimatedCostUsd: input.estimatedCostUsd,
          latencyMs: input.latencyMs,
          success: input.success,
          errorType: input.errorType ?? null,
          metadata: (input.metadata ?? undefined) as any,
        },
      })
      .catch((err: unknown) => {
        // Intentionally swallowed — usage logging must never fail user requests
        console.error("[logAiUsage] Failed to persist AI usage log:", err);
      });
  });
}

/** Waits between settle attempts; a hold left pending blocks the cap all day. */
const SETTLE_RETRY_DELAYS_MS = [100, 400];

/**
 * Replace a budget reservation (see reserveWorkspaceBudget) with the call's
 * real usage, once: a settled row is never rewritten. Await it, so the write
 * finishes inside the request. A failed write is retried (RA-9232: one blip
 * left a known $0 call held at its estimate for the rest of the day). If every
 * attempt fails, or the amount is not a valid sum of money, the reservation
 * keeps its held estimate: the cap overcounts, never undercounts. Never throws.
 * Resolves true when this call settled the row.
 */
export async function settleAiUsage(
  reservationId: string,
  input: AiUsageLogInput,
): Promise<boolean> {
  const amount = input.estimatedCostUsd;
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0) {
    console.error("[settleAiUsage] Invalid amount; the held estimate stays counted:", reservationId, amount);
    return false;
  }
  for (let attempt = 0; ; attempt++) {
    try {
      const { count } = await prisma.aiUsageLog.updateMany({
        where: {
          id: reservationId,
          workspaceId: input.workspaceId,
          metadata: { path: ["reservation"], equals: "pending" },
        },
        data: {
          provider: input.provider,
          model: input.model,
          inputTokens: input.inputTokens,
          outputTokens: input.outputTokens,
          estimatedCostUsd: amount,
          latencyMs: input.latencyMs,
          success: input.success,
          errorType: input.errorType ?? null,
          metadata: {
            ...(input.metadata ?? {}),
            reservation: "settled",
          } as any,
        },
      });
      if (count === 0) {
        console.error("[settleAiUsage] Reservation already settled or missing; left as it is:", reservationId);
      }
      return count > 0;
    } catch (err: unknown) {
      if (attempt >= SETTLE_RETRY_DELAYS_MS.length) {
        console.error("[settleAiUsage] Failed to settle reservation; estimate stays counted:", err);
        return false;
      }
      await new Promise((resolve) => setTimeout(resolve, SETTLE_RETRY_DELAYS_MS[attempt]));
    }
  }
}
