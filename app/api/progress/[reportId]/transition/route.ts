/**
 * POST /api/progress/[reportId]/transition — Advance claim state.
 *
 * Body:
 *   {
 *     key: TransitionKey,
 *     expectedVersion?: number,  // optimistic lock — reject if stale
 *     note?: string
 *   }
 *
 * Board motion M-21 (Sprint 1). Guard functions fleshed out in M-2 follow-up.
 */

import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { canSeeMoney } from "@/lib/auth/redact-money";
import { fieldWorkTransition } from "@/lib/auth/job-history-visibility";
import { applyRateLimit } from "@/lib/rate-limiter";
import { validateCsrf } from "@/lib/csrf";
import { getClientIp } from "@/lib/rate-limiter";
import { transition, TRANSITION_KEYS } from "@/lib/progress/service";
import type { TransitionKey } from "@/lib/progress/service";
import { withIdempotency } from "@/lib/idempotency";
import { apiError, fromException } from "@/lib/api-errors";
import { resolveProgressAuthority } from "../_authority";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ reportId: string }> },
) {
  const csrfError = validateCsrf(request);
  if (csrfError) return csrfError;

  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return apiError(request, {
      code: "UNAUTHORIZED",
      message: "Unauthorized",
      status: 401,
    });
  }
  const userId = session.user.id;

  const rateLimited = await applyRateLimit(request, {
    maxRequests: 60,
    windowMs: 60 * 1000,
    prefix: "progress:transition",
    key: userId,
  });
  if (rateLimited) return rateLimited;

  const { reportId } = await params;

  // RA-1266: progress transitions write append-only audit rows and fan
  // out to integrations (M-21). Retry without idempotency double-writes
  // the transition + double-fires downstream events.
  const response = await withIdempotency(request, userId, async (rawBody) => {
    try {
      let body: { key?: string; expectedVersion?: number; note?: string };
      try {
        const parsedBody: unknown = rawBody ? JSON.parse(rawBody) : {};
        if (
          typeof parsedBody !== "object" ||
          parsedBody === null ||
          Array.isArray(parsedBody)
        ) {
          return apiError(request, {
            code: "VALIDATION",
            message: "JSON body must be an object",
            status: 400,
          });
        }
        body = parsedBody as {
          key?: string;
          expectedVersion?: number;
          note?: string;
        };
      } catch {
        return apiError(request, {
          code: "VALIDATION",
          message: "Invalid JSON body",
          status: 400,
        });
      }

      if (!body.key || !TRANSITION_KEYS.includes(body.key as TransitionKey)) {
        return apiError(request, {
          code: "VALIDATION",
          message: `key must be one of: ${TRANSITION_KEYS.join(", ")}`,
          status: 400,
        });
      }

      const noCache = { "X-RestoreAssist-Idempotency-No-Cache": "true" };
      const closing = body.key === "close_claim";
      // What blocks these can clear, so the same request must be able to succeed.
      const retryable = closing || body.key === "whs_cleared";
      const authority = await resolveProgressAuthority(session, reportId);
      if (!authority.ok) {
        const refusal = apiError(request, {
          code: authority.status === 401 ? "UNAUTHORIZED" : "NOT_FOUND",
          message: authority.reason,
          status: authority.status,
        });
        if (retryable) refusal.headers.set("X-RestoreAssist-Idempotency-No-Cache", "true");
        return refusal;
      }

      const result = await transition({
        reportId,
        key: body.key as TransitionKey,
        actorUserId: userId,
        actorRole: authority.role,
        actorName: session.user.name ?? session.user.email ?? "unknown",
        actorIp: getClientIp(request),
        note: body.note ?? null,
        expectedVersion: body.expectedVersion,
      });

      if (!result.ok) {
        const status =
          result.code === "NOT_FOUND"
            ? 404
            : result.code === "FORBIDDEN"
              ? 403
              : result.code === "STALE_VERSION"
                ? 409
                : result.code === "INVALID_TRANSITION" ||
                    result.code === "GUARD_FAILED"
                  ? 400
                  : 500;
        const hideMoney = result.financial && !(await canSeeMoney(session));
        const message = hideMoney
          ? closing
            ? "Ask the office to check the job before closing it."
            : "Ask the office to check the job."
          : result.message;
        return NextResponse.json(
          {
            error: status === 500 ? "Internal server error" : message,
            code: result.code,
          },
          {
            status,
            headers: retryable || result.financial ? noCache : undefined,
          },
        );
      }
      return NextResponse.json({ data: result.data });
    } catch (error) {
      return fromException(request, error, { stage: "transition" });
    }
  });

  // Recheck access on replay too. A successful write stays idempotent even
  // if the caller has since lost permission to see the evidence snapshot.
  if (response.ok && !(await canSeeMoney(session).catch(() => false))) {
    const { data } = await response.json();
    return NextResponse.json({ data: fieldWorkTransition(data) }, { headers: response.headers });
  }
  return response;
}
