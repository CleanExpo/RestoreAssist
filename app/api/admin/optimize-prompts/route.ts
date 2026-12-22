/**
 * POST /api/admin/optimize-prompts
 *
 * Runs the prompt optimization loop for a given claim type.
 * Returns OptimizationResult JSON with full audit trail.
 *
 * Body: {
 *   claimType: string            // required: "water_damage" | "fire_smoke" | "storm" | "mould" | "contents"
 *   budget?: number              // max Claude API calls (default 30, hard cap 50)
 *   threshold?: number           // min score improvement to promote a variant (default 2)
 *   testCasesPerEval?: number    // test cases per candidate evaluation (default 3)
 *   candidatesPerIteration?: number // candidate edits per iteration (default 3)
 * }
 *
 * Response: OptimizationResult JSON
 */

import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import {
  verifyAdminFromDb,
  verifyPlatformSupportOperator,
} from "@/lib/admin-auth";
import {
  optimizePrompt,
  type OptimizationOptions,
} from "@/lib/ai/prompt-optimizer";
import { withIdempotency } from "@/lib/idempotency";
import { apiError } from "@/lib/api-errors";

const VALID_CLAIM_TYPES = [
  "water_damage",
  "fire_smoke",
  "storm",
  "mould",
  "contents",
] as const;

const PROMPT_OPTIMIZER_CONFIGURATION_ERROR =
  "Prompt optimizer is not configured";
const PROMPT_OPTIMIZER_FAILURE_ERROR = "Prompt optimization failed";

export async function POST(request: NextRequest) {
  const session = await getServerSession(authOptions);
  const auth = await verifyAdminFromDb(session);
  if (auth.response) return auth.response;
  // RA-8043c: the optimiser loop makes up to 50 calls on the platform AI key. Every firm owner is an ADMIN,
  // so the ADMIN check alone let any firm reach it.
  const operator = await verifyPlatformSupportOperator(auth);
  if (operator.response) return operator.response;
  const userId = auth.user!.id;

  // RA-1266: prompt optimization loop burns many Claude API calls
  // (budget 30, hard cap 50). Retry without idempotency doubles spend.
  return withIdempotency(request, userId, async (rawBody) => {
    try {
      let body: Record<string, unknown> = {};
      try {
        body = rawBody ? JSON.parse(rawBody) : {};
      } catch {
        return apiError(request, {
          code: "VALIDATION",
          message: "Invalid JSON body",
          status: 400,
        });
      }
      const {
        claimType,
        budget,
        threshold,
        testCasesPerEval,
        candidatesPerIteration,
      } = body;

      // ── Validate claimType ──
      if (!claimType || typeof claimType !== "string") {
        return apiError(request, {
          code: "VALIDATION",
          message: "claimType is required (string)",
          status: 400,
        });
      }

      if (
        !VALID_CLAIM_TYPES.includes(
          claimType as (typeof VALID_CLAIM_TYPES)[number],
        )
      ) {
        return apiError(request, {
          code: "VALIDATION",
          message: `Invalid claimType "${claimType}". Valid types: ${VALID_CLAIM_TYPES.join(", ")}`,
          status: 400,
        });
      }

      // ── Validate optional numeric params ──
      if (
        budget !== undefined &&
        (typeof budget !== "number" || budget < 1 || budget > 50)
      ) {
        return apiError(request, {
          code: "VALIDATION",
          message: "budget must be a number between 1 and 50",
          status: 400,
        });
      }

      if (
        threshold !== undefined &&
        (typeof threshold !== "number" || threshold < 0)
      ) {
        return apiError(request, {
          code: "VALIDATION",
          message: "threshold must be a non-negative number",
          status: 400,
        });
      }

      if (
        testCasesPerEval !== undefined &&
        (typeof testCasesPerEval !== "number" || testCasesPerEval < 1)
      ) {
        return apiError(request, {
          code: "VALIDATION",
          message: "testCasesPerEval must be a positive number",
          status: 400,
        });
      }

      if (
        candidatesPerIteration !== undefined &&
        (typeof candidatesPerIteration !== "number" ||
          candidatesPerIteration < 1)
      ) {
        return apiError(request, {
          code: "VALIDATION",
          message: "candidatesPerIteration must be a positive number",
          status: 400,
        });
      }

      // ── Run optimizer ──
      const options: OptimizationOptions = {
        claimType,
        ...(typeof budget === "number" && { budget }),
        ...(typeof threshold === "number" && { threshold }),
        ...(typeof testCasesPerEval === "number" && { testCasesPerEval }),
        ...(typeof candidatesPerIteration === "number" && {
          candidatesPerIteration,
        }),
      };

      const result = await optimizePrompt(options);

      return NextResponse.json(result);
    } catch (error: unknown) {
      // RA-1548 — this catch is intentionally left on raw NextResponse: the
      // 503 "not configured" branch has no clean code in the envelope map, and
      // both branches are pinned by exact-shape assertions in __tests__. Kept
      // cohesive rather than half-migrated.
      const message =
        error instanceof Error
          ? error.message
          : "Unknown error during optimization";

      // Distinguish missing API key from other errors
      if (message.includes("ANTHROPIC_API_KEY")) {
        console.error("[optimize-prompts] Configuration error:", error);
        return NextResponse.json(
          { error: PROMPT_OPTIMIZER_CONFIGURATION_ERROR },
          { status: 503 },
        );
      }

      console.error("[optimize-prompts] Error:", error);
      return NextResponse.json(
        { error: PROMPT_OPTIMIZER_FAILURE_ERROR },
        { status: 500 },
      );
    }
  });
}
