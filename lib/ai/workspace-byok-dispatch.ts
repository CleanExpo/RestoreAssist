/**
 * RA-414: Workspace-Aware BYOK Dispatch
 *
 * Higher-level dispatch layer that:
 *   1. Resolves the workspace's encrypted API key from ProviderConnection
 *   2. Determines the correct provider from the requested model
 *   3. Calls byokDispatch (the primitive) with the decrypted key
 *   4. Fires logAiUsage (fire-and-forget) after every call — success or failure
 *
 * This replaces ad-hoc "pass the API key as a string" patterns throughout the
 * codebase. All AI calls that need workspace-level key management should go
 * through workspaceByokDispatch or workspaceRouteAiRequest.
 *
 * BYOK allowlist remains IMMUTABLE — enforced inside byokDispatch.
 */

import {
  byokDispatch,
  BYOK_ALLOWED_MODELS,
  type ByokRequest,
  type ByokResponse,
  type AllowedModel,
} from "./byok-client";
import {
  routeAiRequest,
  type RoutedAiRequest,
  type RoutedAiResponse,
  type RouterConfig,
} from "./model-router";
import {
  logAiUsage,
  settleAiUsage,
  estimateCostUsd,
  type AiProvider as LogAiProvider,
} from "../usage/log-usage";
import {
  getProviderApiKey,
  type AiProvider as ConnectionAiProvider,
} from "../workspace/provider-connections";
import {
  reserveWorkspaceBudget,
  BudgetExceededError,
} from "./budget-guard";
import {
  getAiTaskPolicy,
  type AiTaskClass,
  type AiTaskPolicy,
} from "./task-policy";
import { modelRejectsSamplingParams } from "@/lib/anthropic-models";
import { billedUsage, estimateTextTokens, maxTextTokens, refusedWithoutBilling } from "./call-cost";
import { isValidUsdAmount } from "./budget-guard";

// ─── Provider Mapping ────────────────────────────────────────────────────────

/**
 * Map a BYOK model name to its ProviderConnection AiProvider enum value.
 */
export function modelToConnectionProvider(model: AllowedModel): "ANTHROPIC" | "GOOGLE" | "OPENAI" {
  if (model.startsWith("claude-")) return "ANTHROPIC";
  if (model.startsWith("gemini-")) return "GOOGLE";
  if (model.startsWith("gpt-")) return "OPENAI";
  throw new Error(`Cannot determine provider for model: ${model}`);
}

/**
 * Map a ProviderConnection AiProvider to the log-usage AiProvider type.
 * They share the same values — this cast ensures type safety across modules.
 */
function connectionProviderToLogProvider(
  p: ConnectionAiProvider,
): LogAiProvider {
  return p as LogAiProvider;
}

// ─── Error Classification ────────────────────────────────────────────────────

/** Classify an error string into a terse error type for usage logging. */
function classifyError(err: unknown): string {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  if (msg.includes("401") || (msg.includes("invalid") && msg.includes("key")))
    return "auth";
  if (
    msg.includes("429") ||
    msg.includes("rate_limit") ||
    msg.includes("rate limit")
  )
    return "rate_limit";
  if (
    msg.includes("context_length") ||
    msg.includes("max_tokens") ||
    msg.includes("too long")
  )
    return "context_length";
  if (msg.includes("timeout") || msg.includes("aborted")) return "timeout";
  if (msg.includes("500") || msg.includes("502") || msg.includes("503"))
    return "provider_error";
  return "unknown";
}

// ─── Central Budget Enforcement ──────────────────────────────────────────────

/**
 * Upper-bound image cost per image when dimensions are unknown. Claude 4.7+
 * and 5.x use the high-resolution tier (up to 4,784 visual tokens). GPT-5.4
 * at detail "high" allows 2,500 patches at 1.2 tokens each. Earlier Claude
 * models cap near 1,600, and Gemini 3 defaults to 1,120.
 * https://platform.claude.com/docs/en/build-with-claude/vision
 * https://developers.openai.com/api/docs/guides/images-vision
 * https://ai.google.dev/gemini-api/docs/media-resolution
 */
export function estimateImageTokens(model: string, imageCount: number): number {
  if (imageCount <= 0) return 0;
  const perImage =
    model.startsWith("claude-") && modelRejectsSamplingParams(model)
      ? 4784
      : model.startsWith("gpt-")
        ? 3000
        : 1600;
  return perImage * imageCount;
}

/**
 * Pre-call token count for the budget guard: prompt text, images, and the
 * output limit the request actually asks for (falling back to the task
 * policy). Under-estimating here lets a call past the daily budget, and can
 * keep a long Haiku 5.5 prompt in the cheaper pricing tier. Holds pass
 * maxTextTokens so the text is counted at its worst case (RA-9232); the
 * average estimateTextTokens is only the default for a typical figure.
 */
export function estimatePreCallTokens(
  req: {
    systemPrompt?: string;
    userPrompt?: string;
    visionInputs?: unknown[];
    maxTokens?: number;
  },
  model: string,
  policyMaxOutputTokens: number | undefined,
  countText: (...parts: (string | undefined)[]) => number = estimateTextTokens,
): { inputTokens: number; outputTokens: number } {
  return {
    inputTokens:
      countText(req.systemPrompt, req.userPrompt) +
      estimateImageTokens(model, req.visionInputs?.length ?? 0),
    // 4096 matches the BYOK client's own default output limit.
    outputTokens: req.maxTokens ?? policyMaxOutputTokens ?? 4096,
  };
}

/**
 * Central budget enforcement, run BEFORE dispatch/logging at every workspace
 * chokepoint. Throws BudgetExceededError when a call must be blocked.
 *
 * - Per-call cap: if a policy exists and the pre-call estimate exceeds
 *   policy.maxEstimatedCostUsd, block (reason "per_call_cap").
 * - Daily workspace budget: run when policy is null OR requiresBudgetCheck.
 *   A policy with requiresBudgetCheck === false skips the daily check.
 */
async function enforceBudget(args: {
  workspaceId: string;
  policy: AiTaskPolicy | null;
  estimatedCostUsd: number;
  provider: LogAiProvider;
  model: string;
  taskType: string;
  memberId?: string;
}): Promise<string | null> {
  const { workspaceId, policy, estimatedCostUsd } = args;

  // Per-call cap (policy-driven).
  if (policy && estimatedCostUsd > policy.maxEstimatedCostUsd) {
    throw new BudgetExceededError({
      message: `AI per-call cost cap exceeded for ${policy.taskClass}: estimate $${estimatedCostUsd.toFixed(4)} exceeds cap $${policy.maxEstimatedCostUsd.toFixed(4)}.`,
      budgetUsd: policy.maxEstimatedCostUsd,
      spentTodayUsd: 0,
      remainingUsd: 0,
      reason: "per_call_cap",
    });
  }

  // Daily workspace budget. Skip only when a policy explicitly opts out.
  if (policy && policy.requiresBudgetCheck === false) {
    return null;
  }

  // Check and reserve in one locked step (see reserveWorkspaceBudget).
  const result = await reserveWorkspaceBudget({
    workspaceId,
    estimatedCostUsd,
    provider: args.provider,
    model: args.model,
    taskType: args.taskType,
    memberId: args.memberId,
  });
  if (!result.ok) {
    const reason = result.reason;
    throw new BudgetExceededError({
      message: result.error,
      estimatedCostUsd,
      budgetUsd: result.budgetUsd,
      spentTodayUsd: result.spentTodayUsd,
      remainingUsd: result.remainingUsd,
      reason,
    });
  }
  return result.reservationId;
}

/**
 * What a finished call counts against the budget: the billed usage when the
 * provider reported usable counters (see billedUsage), the full hold when it
 * did not (a 200 with missing or broken usage is never $0), and nothing for a
 * refusal the provider does not bill (see refusedWithoutBilling).
 */
function settledCostUsd(args: {
  success: boolean;
  billedUsd: number | null;
  reservedUsd: number;
  error?: unknown;
}): number {
  if (args.billedUsd !== null) return args.billedUsd;
  if (args.success) return args.reservedUsd;
  return refusedWithoutBilling(args.error) ? 0 : args.reservedUsd;
}

// ─── Types ───────────────────────────────────────────────────────────────────

export interface WorkspaceByokRequest extends Omit<ByokRequest, "apiKey"> {
  /** Workspace to resolve the API key from */
  workspaceId: string;
  /** Optional: WorkspaceMember.id for per-member usage attribution */
  memberId?: string;
  /** Optional: task type for usage log annotation (from AiTaskType) */
  taskType?: string;
}

export interface WorkspaceByokResponse extends ByokResponse {
  /** Estimated cost in USD based on token usage */
  estimatedCostUsd: number;
}

// ─── Core Dispatch ───────────────────────────────────────────────────────────

/**
 * Workspace-aware BYOK dispatch.
 *
 * Resolves the encrypted API key from ProviderConnection for the given workspace
 * and model, then dispatches via byokDispatch. Fires logAiUsage fire-and-forget
 * regardless of success/failure.
 *
 * Throws if no ACTIVE API key is configured for the required provider.
 */
export async function workspaceByokDispatch(
  req: WorkspaceByokRequest,
): Promise<WorkspaceByokResponse> {
  const { workspaceId, memberId, taskType, ...byokFields } = req;
  const provider = modelToConnectionProvider(req.model);

  // 1. Resolve encrypted API key
  const apiKey = await getProviderApiKey(workspaceId, provider);
  if (!apiKey) {
    throw new Error(
      `No active ${provider} API key configured for workspace ${workspaceId}. ` +
        `Please add your API key in Workspace Settings → AI Providers.`,
    );
  }

  // 1b. Central budget enforcement (before dispatch and before logging).
  // A model outside the allowlist is refused here, before anything is
  // reserved, with the same message byokDispatch gives. The refusal is still
  // logged (at $0: no provider was called) so it shows in usage.
  if (!(BYOK_ALLOWED_MODELS as readonly string[]).includes(req.model)) {
    logAiUsage({
      workspaceId,
      memberId,
      provider: connectionProviderToLogProvider(provider),
      model: req.model,
      taskType: taskType ?? "unknown",
      inputTokens: 0,
      outputTokens: 0,
      estimatedCostUsd: 0,
      latencyMs: 0,
      success: false,
      errorType: "model_not_allowed",
      metadata: { workspaceId },
    });
    throw new Error(
      `Model "${req.model}" is not in the BYOK allowlist. Allowed: ${BYOK_ALLOWED_MODELS.join(", ")}`,
    );
  }
  const policy = taskType
    ? getAiTaskPolicy(taskType as AiTaskClass) ?? null
    : null;
  const preCallLogProvider = connectionProviderToLogProvider(provider);
  const preCall = estimatePreCallTokens(
    req,
    req.model,
    policy?.maxOutputTokens,
    maxTextTokens,
  );
  const preCallEstimateUsd = estimateCostUsd(
    preCallLogProvider,
    req.model,
    preCall.inputTokens,
    preCall.outputTokens,
  );
  const reservationId = await enforceBudget({
    workspaceId,
    policy,
    estimatedCostUsd: preCallEstimateUsd,
    provider: preCallLogProvider,
    model: req.model,
    taskType: taskType ?? "unknown",
    memberId,
  });

  // 2. Dispatch via the primitive (allowlist enforced inside)
  const start = Date.now();
  let response: ByokResponse | undefined;
  let dispatchError: unknown;

  try {
    // Ask for exactly the output limit the budget check priced.
    response = await byokDispatch({ ...byokFields, apiKey, maxTokens: preCall.outputTokens });
  } catch (err) {
    dispatchError = err;
  }

  const latencyMs = Date.now() - start;
  const success = response !== undefined;

  // 3. Settle the hold (or log) with what the call cost
  const billed = billedUsage(response?.usage);
  const inputTokens = billed?.inputTokens ?? 0;
  const outputTokens = billed?.outputTokens ?? 0;
  const logProvider = connectionProviderToLogProvider(provider);
  const errorType = dispatchError ? classifyError(dispatchError) : undefined;
  const estimatedCostUsd = settledCostUsd({
    success,
    billedUsd: billed ? estimateCostUsd(logProvider, req.model, inputTokens, outputTokens) : null,
    reservedUsd: preCallEstimateUsd,
    error: dispatchError,
  });

  const usage = {
    workspaceId,
    memberId,
    provider: logProvider,
    model: req.model,
    taskType: taskType ?? "unknown",
    inputTokens,
    outputTokens,
    estimatedCostUsd,
    latencyMs,
    success,
    errorType,
    metadata: { workspaceId },
  };
  if (reservationId) await settleAiUsage(reservationId, usage);
  else logAiUsage(usage);

  // 4. Re-throw on failure
  if (dispatchError) {
    throw dispatchError;
  }

  return {
    ...response!,
    estimatedCostUsd,
  };
}

// ─── Workspace-Aware Router Config ───────────────────────────────────────────

/**
 * Build a RouterConfig for workspaceRouteAiRequest by resolving BYOK keys
 * for the preferred (or first available) ANTHROPIC/OPENAI/GOOGLE provider.
 *
 * Priority order: ANTHROPIC → OPENAI → GOOGLE
 * Falls back to the first ACTIVE provider found.
 */
export async function resolveWorkspaceRouterConfig(
  workspaceId: string,
  preferredModel?: AllowedModel,
): Promise<RouterConfig | null> {
  // If a preferred model is specified, try its provider first
  if (preferredModel) {
    const provider = modelToConnectionProvider(preferredModel);
    const apiKey = await getProviderApiKey(workspaceId, provider);
    if (apiKey) {
      return { byokModel: preferredModel, byokApiKey: apiKey };
    }
  }

  // Try providers in priority order
  const fallbacks: Array<{
    provider: ConnectionAiProvider;
    model: AllowedModel;
  }> = [
    { provider: "ANTHROPIC", model: "claude-sonnet-4-6" },
    { provider: "OPENAI", model: "gpt-5.4-mini" },
    { provider: "GOOGLE", model: "gemini-3.1-flash" },
  ];

  for (const { provider, model } of fallbacks) {
    const apiKey = await getProviderApiKey(workspaceId, provider);
    if (apiKey) {
      return { byokModel: model, byokApiKey: apiKey };
    }
  }

  return null; // No active providers configured
}

/**
 * Workspace-aware version of routeAiRequest.
 *
 * Resolves the workspace's BYOK key, then calls routeAiRequest which handles
 * basic/premium tier routing (RestoreAssist AI vs BYOK).
 * Fires logAiUsage fire-and-forget on completion.
 *
 * Throws if no ACTIVE API key is configured for any provider.
 */
export async function workspaceRouteAiRequest(
  workspaceId: string,
  req: RoutedAiRequest,
  options?: {
    memberId?: string;
    preferredModel?: AllowedModel;
  },
): Promise<RoutedAiResponse> {
  const config = await resolveWorkspaceRouterConfig(
    workspaceId,
    options?.preferredModel,
  );

  if (!config) {
    throw new Error(
      `No active AI provider configured for workspace ${workspaceId}. ` +
        `Please add at least one API key in Workspace Settings → AI Providers.`,
    );
  }

  // Central budget enforcement (before dispatch and before logging).
  const policy =
    getAiTaskPolicy(req.taskType as unknown as AiTaskClass) ?? null;
  let preCallLogProvider: LogAiProvider;
  try {
    preCallLogProvider = connectionProviderToLogProvider(
      modelToConnectionProvider(config.byokModel),
    );
  } catch {
    preCallLogProvider = "GEMMA";
  }
  const preCall = estimatePreCallTokens(
    req,
    config.byokModel,
    policy?.maxOutputTokens,
    maxTextTokens,
  );
  const preCallEstimateUsd = estimateCostUsd(
    preCallLogProvider,
    config.byokModel,
    preCall.inputTokens,
    preCall.outputTokens,
  );
  const reservationId = await enforceBudget({
    workspaceId,
    policy,
    estimatedCostUsd: preCallEstimateUsd,
    provider: preCallLogProvider,
    model: config.byokModel,
    taskType: req.taskType,
    memberId: options?.memberId,
  });

  const start = Date.now();
  let response: RoutedAiResponse | undefined;
  let routeError: unknown;

  try {
    // Ask for exactly the output limit the budget check priced.
    response = await routeAiRequest({ ...req, maxTokens: preCall.outputTokens }, config);
  } catch (err) {
    routeError = err;
  }

  const latencyMs = Date.now() - start;
  const success = response !== undefined;

  // Determine provider from model used
  const modelUsed = (response?.model ?? config.byokModel) as AllowedModel;
  let logProvider: LogAiProvider;
  try {
    logProvider = connectionProviderToLogProvider(
      modelToConnectionProvider(modelUsed),
    );
  } catch {
    logProvider = "GEMMA"; // self-hosted fallback
  }

  // Only usable token usage proves the real cost. A tier that returns a cost
  // without it (computed from absent counts as $0) keeps the hold.
  const billed = billedUsage(response?.usage);
  const inputTokens = billed?.inputTokens ?? 0;
  const outputTokens = billed?.outputTokens ?? 0;
  const errorType = routeError ? classifyError(routeError) : undefined;
  const estimatedCostUsd = settledCostUsd({
    success,
    billedUsd: billed
      ? isValidUsdAmount(response?.estimatedCostUsd)
        ? response.estimatedCostUsd
        : estimateCostUsd(logProvider, modelUsed, inputTokens, outputTokens)
      : null,
    reservedUsd: preCallEstimateUsd,
    error: routeError,
  });

  const usage = {
    workspaceId,
    memberId: options?.memberId,
    provider: logProvider,
    model: modelUsed,
    taskType: req.taskType,
    inputTokens,
    outputTokens,
    estimatedCostUsd,
    latencyMs,
    success,
    errorType,
    metadata: {
      workspaceId,
      tier: response?.tier,
      fellBack: response?.fellBack,
    },
  };
  if (reservationId) await settleAiUsage(reservationId, usage);
  else logAiUsage(usage);

  if (routeError) {
    throw routeError;
  }

  // The cost that was logged against the budget, so callers can show it.
  return { ...response!, estimatedCostUsd };
}
