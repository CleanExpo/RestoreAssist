import { NextRequest, NextResponse } from "next/server";
import type {
  BudgetCheckResult,
  BudgetExceededError,
} from "@/lib/ai/budget-guard";
import { apiError } from "@/lib/api-errors";

/**
 * The answer for a refused budget reservation: 429 when the daily cap is
 * spent, 503 when the budget could not be checked (busy or failed database).
 * An unavailable check carries no real spend figures, so none are shown;
 * telling the user their budget is gone would be false.
 */
export function budgetRefusalResponse(
  refusal: Extract<BudgetCheckResult, { ok: false }>,
): NextResponse {
  if (refusal.reason === "check_unavailable") {
    return NextResponse.json(
      {
        error:
          "The AI budget check is unavailable right now. Try again in a few minutes.",
        code: "GOVERNOR_UNAVAILABLE",
      },
      { status: 503 },
    );
  }
  // A spent budget describes only this moment (it resets daily and can be
  // raised), so an idempotent retry must be evaluated again, not replayed.
  return NextResponse.json(
    {
      error: refusal.error,
      remainingUsd: refusal.remainingUsd,
      budgetUsd: refusal.budgetUsd,
    },
    { status: 429, headers: { [IDEMPOTENCY_NO_CACHE_HEADER]: "true" } },
  );
}

/** Tells withIdempotency not to store this answer for replay. */
const IDEMPOTENCY_NO_CACHE_HEADER = "X-RestoreAssist-Idempotency-No-Cache";

/** The user-facing sentence for a thrown budget refusal (RA-9232). */
export function budgetExceededMessage(err: BudgetExceededError): string {
  if (err.reason === "per_call_cap") {
    return "This photo set is too large for one AI request. Try fewer photos at a time.";
  }
  if (err.remainingUsd <= 0) {
    return "Today's AI budget is used up. It resets at 10 am Brisbane time (11 am in Sydney and Melbourne during daylight saving), or you can raise the budget in Workspace Settings \u2192 AI Providers.";
  }

  const cost = err.estimatedCostUsd;
  const remaining = err.remainingUsd;
  // Keep sub-cent differences visible for small requests.
  const digits =
    remaining < 0.01 || cost?.toFixed(2) === remaining.toFixed(2) ? 6 : 2;
  const estimate = cost == null ? "" : ` (estimated $${cost.toFixed(digits)})`;
  return `This request${estimate} is more than the $${remaining.toFixed(digits)} left today. Try fewer photos.`;
}

/**
 * The answer for a BudgetExceededError thrown by workspaceRouteAiRequest:
 * 503 when the budget could not be checked, 429 otherwise. Every route that
 * calls the throwing dispatcher uses this, so none answers 500 (RA-9232).
 * The answer is marked no-cache so withIdempotency never replays it.
 */
export function budgetExceededResponse(
  request: NextRequest | undefined,
  err: BudgetExceededError,
): NextResponse {
  const response =
    err.reason === "check_unavailable"
      ? apiError(request, {
          code: "GOVERNOR_UNAVAILABLE",
          message:
            "The AI budget check is unavailable right now. Try again in a few minutes.",
          status: 503,
          err,
          stage: "budget",
        })
      : apiError(request, {
          code: "RATE_LIMITED",
          message: budgetExceededMessage(err),
          status: 429,
          err,
          stage: "budget",
        });
  // A refusal describes only this moment (the budget resets daily and can be
  // raised), so an idempotent retry must be evaluated again, not replayed.
  response.headers.set(IDEMPOTENCY_NO_CACHE_HEADER, "true");
  return response;
}
