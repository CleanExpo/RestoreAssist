/**
 * RA-1260 — POST /api/auth/2fa/enable
 *
 * Opens the sealed `pending` value made by /setup and verifies a 6-digit TOTP
 * code against the key inside it. If it matches, stores that key, flips
 * `twoFactorEnabled` to true and stamps `twoFactorEnabledAt`. The user's next
 * login will prompt for a code.
 *
 * RA-8776 — the only writer of `twoFactorSecret` (bar /disable, which clears
 * it), and it only ever writes to an account whose 2FA is off.
 *
 * RA-8813 - and only to an account with a password. The write itself carries
 * that condition, so a password removed after the check cannot slip through.
 *
 * Body: { code: string, pending: string }
 */

import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { validateCsrf } from "@/lib/csrf";
import { applyRateLimit } from "@/lib/rate-limiter";
import { encryptTotpSecret } from "@/lib/auth/totp-secret";
import {
  verifyToken,
  generateRecoveryCodes,
  serializeRecoveryCodes,
} from "@/lib/auth/two-factor";
import { openPendingSecret } from "@/lib/auth/two-factor-pending";
import { logTwoFactorEvent } from "@/lib/auth/two-factor-proof";
import {
  hasPasswordOnFile,
  NO_PASSWORD_MESSAGE,
  PASSWORD_ON_FILE_WHERE,
} from "@/lib/auth/two-factor-no-password";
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

  // RA-1260 — rate-limit code-verify attempts to blunt online brute force.
  // At 5 tries per 5 min and 6-digit codes, expected-guess count to crack
  // stays in the hundreds-of-years range. Keyed on session.user.id (CLAUDE.md
  // rule 8) so rotating source IPs can't multiply the per-user attempt budget.
  const rateLimited = await applyRateLimit(req, {
    maxRequests: 5,
    windowMs: 5 * 60 * 1000,
    prefix: "2fa-enable",
    key: session.user.id,
    failClosedOnUpstashError: true, // RA-6940 — fail closed on limiter-store outage
  });
  if (rateLimited) return rateLimited;

  let body: { code?: unknown; pending?: unknown } | null;
  try {
    body = await req.json();
  } catch {
    return apiError(req, {
      code: "VALIDATION",
      message: "Invalid JSON body",
      status: 400,
    });
  }

  const code = typeof body?.code === "string" ? body.code.trim() : "";
  if (!/^\d{6}$/.test(code)) {
    return apiError(req, {
      code: "VALIDATION",
      message: "Enter the 6-digit code from your authenticator app",
      status: 400,
    });
  }

  const userId = session.user.id;
  const refuse = async (reason: string, message: string, status: 400 | 409) => {
    await logTwoFactorEvent(req, userId, "TWO_FACTOR_REFUSED", {
      action: "enable",
      reason,
    });
    return apiError(req, {
      code: status === 409 ? "CONFLICT" : "VALIDATION",
      message,
      status,
    });
  };
  const refuseAlreadyOn = () =>
    refuse(
      "already_on",
      "Two-factor authentication is already on. To change device, turn it off first.",
      409,
    );
  const refuseNoPassword = () =>
    refuse("no_password", NO_PASSWORD_MESSAGE, 409);

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { twoFactorEnabled: true, password: true },
  });
  if (!user) {
    return apiError(req, {
      code: "NOT_FOUND",
      message: "User not found",
      status: 404,
    });
  }
  if (user.twoFactorEnabled) return refuseAlreadyOn();
  if (!hasPasswordOnFile(user.password)) return refuseNoPassword();

  const opened = openPendingSecret(userId, body?.pending);
  if (!opened.ok) {
    return refuse(
      opened.reason,
      opened.reason === "pending_expired"
        ? "This set up has expired. Start set up again and scan the new QR code."
        : "Run set up first, then enter the code from your authenticator app.",
      400,
    );
  }

  if (!verifyToken(opened.secretBase32, code)) {
    return refuse(
      "code_wrong",
      "Code didn't match. Make sure your device clock is accurate and try the next code.",
      400,
    );
  }

  // RA-1588 — mint recovery codes at enrolment so losing the authenticator
  // device is not a permanent lockout. Plain codes are returned ONCE in
  // this response; the DB stores only bcrypt hashes. Each code is
  // single-use and spliced out on consumption.
  const { plain: recoveryCodes, hashed } = await generateRecoveryCodes();

  // Conditional on "off": of two requests at once, only one can win. And on a
  // password still being on file (RA-8813).
  const enabled = await prisma.user.updateMany({
    where: { id: userId, twoFactorEnabled: false, ...PASSWORD_ON_FILE_WHERE },
    data: {
      twoFactorEnabled: true,
      twoFactorSecret: encryptTotpSecret(opened.secretBase32),
      twoFactorEnabledAt: new Date(),
      twoFactorRecoveryCodes: serializeRecoveryCodes(hashed),
    },
  });
  if (enabled.count !== 1) {
    const now = await prisma.user.findUnique({
      where: { id: userId },
      select: { twoFactorEnabled: true },
    });
    if (!now) {
      return apiError(req, {
        code: "NOT_FOUND",
        message: "User not found",
        status: 404,
      });
    }
    return now.twoFactorEnabled ? refuseAlreadyOn() : refuseNoPassword();
  }

  await logTwoFactorEvent(req, userId, "TWO_FACTOR_ENABLED", {
    action: "enable",
  });

  return NextResponse.json(
    {
      success: true,
      message: "Two-factor authentication enabled.",
      recoveryCodes,
      recoveryCodesWarning:
        "Save these recovery codes somewhere safe. Each is single-use and can log you in if you lose your authenticator device. They will not be shown again.",
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
