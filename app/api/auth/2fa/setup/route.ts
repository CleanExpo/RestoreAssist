/**
 * RA-1260 — POST /api/auth/2fa/setup
 *
 * Generates a fresh TOTP secret for the current user and returns the
 * otpauth:// URL, a QR-code data URI and a sealed `pending` value. Does NOT
 * enable 2FA — the user must then POST `pending` and a valid 6-digit code to
 * /enable, proving they can read the secret from their authenticator app.
 *
 * RA-8776 — this route writes nothing to the account, and refuses when 2FA is
 * already on. To move to a new device, turn 2FA off first (which needs proof).
 *
 * RA-8813 - also refuses an account with no password (Google or Apple only):
 * with 2FA on, that account would have no way to sign in.
 */

import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import QRCode from "qrcode";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { validateCsrf } from "@/lib/csrf";
import { applyRateLimit } from "@/lib/rate-limiter";
import { generateSecret } from "@/lib/auth/two-factor";
import { sealPendingSecret } from "@/lib/auth/two-factor-pending";
import { logTwoFactorEvent } from "@/lib/auth/two-factor-proof";
import {
  hasPasswordOnFile,
  NO_PASSWORD_MESSAGE,
} from "@/lib/auth/two-factor-no-password";
import { apiError, fromException } from "@/lib/api-errors";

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

  const rateLimited = await applyRateLimit(req, {
    maxRequests: 10,
    windowMs: 15 * 60 * 1000,
    prefix: "2fa-setup",
    key: session.user.id,
    failClosedOnUpstashError: true, // RA-6940 — fail closed on limiter-store outage
  });
  if (rateLimited) return rateLimited;

  const user = await prisma.user.findUnique({
    where: { id: session.user.id },
    select: { id: true, email: true, password: true, twoFactorEnabled: true },
  });
  if (!user) {
    return apiError(req, {
      code: "NOT_FOUND",
      message: "User not found",
      status: 404,
    });
  }
  if (user.twoFactorEnabled) {
    await logTwoFactorEvent(req, user.id, "TWO_FACTOR_REFUSED", {
      action: "setup",
      reason: "already_on",
    });
    return apiError(req, {
      code: "CONFLICT",
      message:
        "Two-factor authentication is already on. To change device, turn it off first.",
      status: 409,
    });
  }
  if (!hasPasswordOnFile(user.password)) {
    await logTwoFactorEvent(req, user.id, "TWO_FACTOR_REFUSED", {
      action: "setup",
      reason: "no_password",
    });
    return apiError(req, {
      code: "CONFLICT",
      message: NO_PASSWORD_MESSAGE,
      status: 409,
    });
  }

  try {
    const { secretBase32, otpauthUrl } = generateSecret(user.email);
    const pending = sealPendingSecret(user.id, secretBase32);
    const qrDataUrl = await QRCode.toDataURL(otpauthUrl, { width: 256 });

    return NextResponse.json(
      {
        otpauthUrl,
        qrDataUrl,
        // Surface the raw secret once so the user can type it into an app
        // that doesn't scan QR codes. Never returned on subsequent reads.
        manualEntryKey: secretBase32,
        pending,
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    return fromException(req, err, { stage: "2fa-setup" });
  }
}
