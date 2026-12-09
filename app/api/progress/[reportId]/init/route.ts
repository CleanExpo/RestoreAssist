/**
 * POST /api/progress/[reportId]/init — Bootstrap ClaimProgress for a Report.
 *
 * Called automatically by other Progress-aware endpoints when a report first
 * transitions to a state that warrants Progress tracking. Idempotent — returns
 * 409 ALREADY_EXISTS if a ClaimProgress row is already present.
 *
 * Board motion M-21 (Sprint 1).
 */

import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { applyRateLimit } from "@/lib/rate-limiter";
import { validateCsrf } from "@/lib/csrf";
import { init } from "@/lib/progress/service";
import { withIdempotency } from "@/lib/idempotency";
import { apiError, fromException } from "@/lib/api-errors";
import { readOptionalBodyId } from "@/lib/auth/body-id";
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
    maxRequests: 30,
    windowMs: 60 * 1000,
    prefix: "progress:init",
    key: userId,
  });
  if (rateLimited) return rateLimited;

  const { reportId } = await params;

  // RA-1266: layered with the 409 ALREADY_EXISTS guard — catches retries
  // in the TOCTOU window before the first init commits.
  return withIdempotency(request, userId, async (rawBody) => {
    try {
      const authority = await resolveProgressAuthority(session, reportId);
      if (!authority.ok) {
        return apiError(request, {
          code: authority.status === 401 ? "UNAUTHORIZED" : "NOT_FOUND",
          message: authority.reason,
          status: authority.status,
        });
      }

      let body: { inspectionId?: unknown } = {};
      try {
        body = rawBody ? JSON.parse(rawBody) : {};
      } catch {
        body = {};
      }

      // RA-8887: a malformed inspectionId (a number, boolean or object) is
      // refused here, so it can never skip the service's owner check.
      const inspectionRef = readOptionalBodyId(
        body.inspectionId,
        "inspectionId",
      );
      if (!inspectionRef.ok) {
        return apiError(request, {
          code: "VALIDATION",
          message: inspectionRef.message,
          status: 400,
        });
      }

      const result = await init({
        reportId,
        actorUserId: userId,
        actorRole: authority.role,
        actorName: session.user.name ?? session.user.email ?? "unknown",
        inspectionId: inspectionRef.id ?? null,
      });

      if (!result.ok) {
        const status =
          result.code === "NOT_FOUND"
            ? 404
            : result.code === "FORBIDDEN"
              ? 403
              : result.code === "ALREADY_EXISTS"
                ? 409
                : 500;
        return NextResponse.json(
          { error: status === 500 ? "Internal server error" : result.message },
          { status },
        );
      }
      return NextResponse.json({ data: result.data }, { status: 201 });
    } catch (error) {
      return fromException(request, error, { stage: "init" });
    }
  });
}
