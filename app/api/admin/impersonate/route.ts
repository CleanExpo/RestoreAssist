/**
 * RA-1352 — start admin impersonation session.
 *
 * POST { targetUserId, reason } →
 *   { token, expiresAt, audit: { id, startedAt } }
 *
 * Platform-staff only. The lookup is by user id with no organisation
 * predicate, so a tenant ADMIN must never reach it. The staff allowlist
 * (`PLATFORM_SUPPORT_USER_IDS`) is checked before the feature flag —
 * the flag must not be the only thing standing between a customer and
 * any-user-by-id (RA-7592).
 *
 * Writes an AdminImpersonation audit row + returns a signed, short-lived
 * (30 min) token. Integrating the token into the runtime session is a
 * follow-up gated on security review.
 */

import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { applyRateLimit, getClientIp } from "@/lib/rate-limiter";
import { validateCsrf } from "@/lib/csrf";
import {
  IMPERSONATION_TTL_MS,
  issueImpersonationToken,
  serializeToken,
} from "@/lib/admin-impersonation";
import { apiError } from "@/lib/api-errors";
import { readEnv } from "@/lib/env";
import {
  verifyAdminFromDb,
  verifyPlatformSupportOperator,
} from "@/lib/admin-auth";

export async function POST(request: NextRequest) {
  // RA-1545 — defence-in-depth. Session cookies are SameSite=Lax by
  // default, but impersonation is a high-blast-radius action; adding
  // explicit origin-check removes the "cookie-attached cross-origin POST
  // from a malicious page" edge case. Rate-limit is IP-based; a compromised
  // admin browser can still issue tokens, but flooding is bounded.
  const csrfErr = validateCsrf(request);
  if (csrfErr) return csrfErr;

  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return apiError(request, {
      code: "UNAUTHORIZED",
      message: "Unauthorized",
      status: 401,
    });
  }
  const auth = await verifyAdminFromDb(session);
  if (auth.response) return auth.response;
  const operator = await verifyPlatformSupportOperator(auth);
  if (operator.response) return operator.response;

  // RA-1592 — feature flag gate. Impersonation mints a token but the
  // runtime session-swap is still pending security review. Until the
  // runtime integration ships, this endpoint returns 501 so the
  // half-built surface can't mislead a support operator into thinking
  // they've actually impersonated. The existing audit/rate-limit
  // scaffolding above still runs in dev (flag=true) so the future
  // wiring PR can test against it.
  if (readEnv("ENABLE_ADMIN_IMPERSONATION") !== "true") {
    console.info(
      "[admin-impersonation.start] attempted while feature-flag off",
      JSON.stringify({ adminUserId: session.user.id }),
    );
    return NextResponse.json(
      {
        error:
          "Admin impersonation is not yet enabled in this environment. The token-mint path is built, but runtime session-swap is pending security review.",
        code: "FEATURE_DISABLED",
      },
      { status: 501 },
    );
  }

  // RA-1545 — bound token-mint rate per admin. A genuine support flow issues
  // 1-2 tokens/minute at most; this cap is far above the real workflow but
  // catches compromised admin credentials trying to mint many.
  const rateLimited = await applyRateLimit(request, {
    windowMs: 60 * 1000,
    maxRequests: 10,
    prefix: "admin:impersonate:start",
    key: session.user.id,
  });
  if (rateLimited) return rateLimited;

  const body = (await request.json().catch(() => null)) as {
    targetUserId?: unknown;
    reason?: unknown;
  } | null;

  const targetUserId =
    typeof body?.targetUserId === "string" ? body.targetUserId.trim() : "";
  const reason = typeof body?.reason === "string" ? body.reason.trim() : "";

  if (!targetUserId) {
    return NextResponse.json(
      { error: "targetUserId is required" },
      { status: 400 },
    );
  }
  if (!reason || reason.length < 8) {
    return NextResponse.json(
      {
        error:
          "reason is required (min 8 chars). Reference a support ticket or incident id.",
      },
      { status: 400 },
    );
  }
  if (targetUserId === session.user.id) {
    return NextResponse.json(
      { error: "Cannot impersonate yourself" },
      { status: 400 },
    );
  }

  // Verify target exists before minting a token for it
  const target = await prisma.user.findUnique({
    where: { id: targetUserId },
    select: { id: true, email: true },
  });
  if (!target) {
    return apiError(request, {
      code: "NOT_FOUND",
      message: "Target user not found",
      status: 404,
    });
  }

  const token = issueImpersonationToken(session.user.id, target.id);
  const expiresAt = new Date(token.expiresAt);
  const ua = request.headers.get("user-agent") ?? null;
  const ip = getClientIp(request);

  const audit = await prisma.adminImpersonation.create({
    data: {
      adminUserId: session.user.id,
      targetUserId: target.id,
      tokenId: token.jti,
      reason,
      ipAddress: ip,
      userAgent: ua,
      expiresAt,
    },
    select: { id: true, startedAt: true },
  });

  // Loud log — every impersonation start shows up in Vercel Observability
  // tagged with the audit id so it's one click to the DB row.
  console.info(
    "[admin-impersonation.start]",
    JSON.stringify({
      auditId: audit.id,
      adminUserId: session.user.id,
      targetUserId: target.id,
      reason,
      ip,
      ttlMs: IMPERSONATION_TTL_MS,
    }),
  );

  return NextResponse.json({
    token: serializeToken(token),
    expiresAt: expiresAt.toISOString(),
    audit: {
      id: audit.id,
      startedAt: audit.startedAt.toISOString(),
      targetEmail: target.email,
    },
  });
}
