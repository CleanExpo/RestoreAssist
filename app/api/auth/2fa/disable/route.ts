/**
 * RA-1260 — POST /api/auth/2fa/disable
 *
 * Turns 2FA off and clears the key and the recovery codes. Requires proof (see
 * lib/auth/two-factor-proof.ts) so a momentarily-unattended logged-in session
 * can't be used to remove the second factor silently.
 *
 * Body: { currentPassword: string } or, with no password set, { code: string }
 */

import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { validateCsrf } from "@/lib/csrf";
import { applyRateLimit } from "@/lib/rate-limiter";
import {
  logTwoFactorEvent,
  proveAccountHolder,
  readProofBody,
} from "@/lib/auth/two-factor-proof";
import { apiError } from "@/lib/api-errors";

export async function POST(req: NextRequest) {
  const csrfError = validateCsrf(req);
  if (csrfError) return csrfError;

  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    return apiError(req, {
      code: "UNAUTHORIZED",
      message: "Unauthorized",
      status: 401,
    });
  }

  // RA-1260 — rate-limit password-check attempts. Keyed on session.user.id
  // (CLAUDE.md rule 8) so rotating source IPs can't multiply the per-user
  // attempt budget.
  const rateLimited = await applyRateLimit(req, {
    maxRequests: 5,
    windowMs: 15 * 60 * 1000,
    prefix: "2fa-disable",
    key: session.user.id,
    failClosedOnUpstashError: true, // RA-6940 — fail closed on limiter-store outage
  });
  if (rateLimited) return rateLimited;

  const submitted = await readProofBody(req);
  if (!submitted) {
    return apiError(req, {
      code: "VALIDATION",
      message: "Invalid JSON body",
      status: 400,
    });
  }
  if (!submitted.currentPassword && !submitted.code) {
    return apiError(req, {
      code: "VALIDATION",
      message:
        "Enter your current password. If this account has no password, enter a code.",
      status: 400,
    });
  }

  const userId = session.user.id;
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      password: true,
      twoFactorSecret: true,
      twoFactorRecoveryCodes: true,
    },
  });
  if (!user) {
    return apiError(req, {
      code: "NOT_FOUND",
      message: "User not found",
      status: 404,
    });
  }

  const refuse = async (reason: string, message: string, status: 400 | 409) => {
    await logTwoFactorEvent(req, userId, "TWO_FACTOR_REFUSED", {
      action: "disable",
      reason,
    });
    return apiError(req, {
      code: status === 409 ? "CONFLICT" : "VALIDATION",
      message,
      status,
    });
  };

  const proof = await proveAccountHolder(user, submitted);
  if (!proof.ok) return refuse(proof.reason, proof.message, 400);

  // Conditional on the row the proof was checked against, so a recovery code
  // used by a sign-in meanwhile cannot also turn two-factor off.
  const disabled = await prisma.user.updateMany({
    where: {
      id: userId,
      password: user.password,
      twoFactorSecret: user.twoFactorSecret,
      twoFactorRecoveryCodes: user.twoFactorRecoveryCodes,
    },
    data: {
      twoFactorEnabled: false,
      twoFactorSecret: null,
      twoFactorEnabledAt: null,
      twoFactorRecoveryCodes: null,
    },
  });
  if (disabled.count !== 1) {
    return refuse(
      "changed_meanwhile",
      "Your two-factor settings just changed. Please try again.",
      409,
    );
  }

  await logTwoFactorEvent(req, userId, "TWO_FACTOR_DISABLED", {
    action: "disable",
    method: proof.method,
  });

  return NextResponse.json({
    success: true,
    message: "Two-factor authentication disabled.",
  });
}
