import { NextResponse } from "next/server";
import type { BudgetCheckResult } from "@/lib/ai/budget-guard";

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
  return NextResponse.json(
    {
      error: refusal.error,
      remainingUsd: refusal.remainingUsd,
      budgetUsd: refusal.budgetUsd,
    },
    { status: 429 },
  );
}
