/**
 * RA-8776 - POST /api/auth/2fa/recovery-codes
 *
 * Makes 10 new recovery codes and shows them once. The old ones stop working,
 * but only after the account holder has proved who they are (see
 * lib/auth/two-factor-proof.ts).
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
  generateRecoveryCodes,
  serializeRecoveryCodes,
} from "@/lib/auth/two-factor";
import {
  logTwoFactorEvent,
  proveAccountHolder,
  readProofBody,
} from "@/lib/auth/two-factor-proof";
import { apiError } from "@/lib/api-errors";

const ACTION = "recovery_codes";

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
  const userId = session.user.id;

  const rateLimited = await applyRateLimit(req, {
    maxRequests: 5,
    windowMs: 15 * 60 * 1000,
    prefix: "2fa-disable", // one budget with /disable
    key: userId,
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

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      password: true,
      twoFactorEnabled: true,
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
      action: ACTION,
      reason,
    });
    return apiError(req, {
      code: status === 409 ? "CONFLICT" : "VALIDATION",
      message,
      status,
    });
  };

  if (!user.twoFactorEnabled) {
    return refuse("already_off", "Two-factor authentication is off", 409);
  }

  const proof = await proveAccountHolder(user, submitted);
  if (!proof.ok) {
    if (proof.attempted) return refuse(proof.reason, proof.message, 400);
    return apiError(req, {
      code: "VALIDATION",
      message: proof.message,
      status: 400,
    });
  }

  const { plain, hashed } = await generateRecoveryCodes();
  // Conditional on the row the proof was checked against: a sign-in that used
  // a code meanwhile, or a second request, must not be overwritten silently.
  const replaced = await prisma.user.updateMany({
    where: {
      id: userId,
      twoFactorEnabled: true,
      password: user.password,
      twoFactorSecret: user.twoFactorSecret,
      twoFactorRecoveryCodes: user.twoFactorRecoveryCodes,
    },
    data: { twoFactorRecoveryCodes: serializeRecoveryCodes(hashed) },
  });
  if (replaced.count !== 1) {
    return refuse(
      "changed_meanwhile",
      "Your two-factor settings just changed. Please try again.",
      409,
    );
  }

  await logTwoFactorEvent(req, userId, "TWO_FACTOR_RECOVERY_CODES_REPLACED", {
    action: ACTION,
    method: proof.method,
  });

  return NextResponse.json(
    { success: true, recoveryCodes: plain },
    { headers: { "Cache-Control": "no-store" } },
  );
}
