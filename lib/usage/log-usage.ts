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

/**
 * Replace a budget reservation (see reserveWorkspaceBudget) with the call's
 * real usage, once: a settled row is never rewritten. Fire-and-forget like
 * logAiUsage. If the update fails, the reservation keeps its estimated cost,
 * so the daily cap still counts it.
 */
export function settleAiUsage(
  reservationId: string,
  input: AiUsageLogInput,
): void {
  setImmediate(() => {
    prisma.aiUsageLog
      .updateMany({
        where: {
          id: reservationId,
          metadata: { path: ["reservation"], equals: "pending" },
        },
        data: {
          provider: input.provider,
          model: input.model,
          inputTokens: input.inputTokens,
          outputTokens: input.outputTokens,
          estimatedCostUsd: input.estimatedCostUsd,
          latencyMs: input.latencyMs,
          success: input.success,
          errorType: input.errorType ?? null,
          metadata: {
            ...(input.metadata ?? {}),
            reservation: "settled",
          } as any,
        },
      })
      .then(({ count }) => {
        if (count === 0) {
          console.error("[settleAiUsage] Reservation already settled or missing; left as it is:", reservationId);
        }
      })
      .catch((err: unknown) => {
        console.error(
          "[settleAiUsage] Failed to settle reservation; estimate stays counted:",
          err,
        );
      });
  });
}
