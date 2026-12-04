/**
 * RA-8776 - the one owner of "is this really the account holder?" for changing
 * two-factor. Used by /disable and /recovery-codes.
 *
 * - An account with a password proves itself with the password, and only that.
 * - An account with no password (Google or Apple only) uses a current code from
 *   the authenticator app, or one of its recovery codes.
 *
 * Both routes use the rate-limit prefix "2fa-disable", so a caller cannot get a
 * second budget of guesses by switching route. The limit is written out in each
 * route because the fail-closed guard reads it there.
 */

import bcrypt from "bcryptjs";
import type { NextRequest } from "next/server";
import { readTotpSecret } from "@/lib/auth/totp-secret";
import {
  consumeRecoveryCode,
  parseRecoveryCodes,
  verifyToken,
} from "@/lib/auth/two-factor";
import {
  extractRequestContext,
  logSecurityEvent,
  type SecurityEventType,
} from "@/lib/security-audit";

/** Never put a key, code, hash or password in `details`. */
export async function logTwoFactorEvent(
  req: NextRequest,
  userId: string,
  eventType: Extract<SecurityEventType, `TWO_FACTOR_${string}`>,
  details: { action: string; reason?: string; method?: string },
): Promise<void> {
  await logSecurityEvent({
    eventType,
    severity: eventType === "TWO_FACTOR_ENABLED" ? "INFO" : "WARNING",
    userId,
    ...extractRequestContext(req),
    details,
  });
}

export interface ProofAccount {
  password: string | null;
  twoFactorSecret: string | null;
  twoFactorRecoveryCodes: string | null;
}

export type ProofResult =
  | { ok: true; method: "password" | "authenticator" | "recovery_code" }
  | { ok: false; attempted: boolean; reason: string; message: string };

export async function proveAccountHolder(
  account: ProofAccount,
  submitted: { currentPassword: string; code: string },
): Promise<ProofResult> {
  if (account.password) {
    if (!submitted.currentPassword) {
      return {
        ok: false,
        attempted: Boolean(submitted.code),
        reason: "password_required",
        message: "Enter your current password",
      };
    }
    return (await bcrypt.compare(submitted.currentPassword, account.password))
      ? { ok: true, method: "password" }
      : {
          ok: false,
          attempted: true,
          reason: "password_wrong",
          message: "Current password is incorrect",
        };
  }

  if (!submitted.code) {
    return {
      ok: false,
      attempted: Boolean(submitted.currentPassword),
      reason: "code_required",
      message:
        "This account has no password. Enter a code from your authenticator app, or a recovery code",
    };
  }

  const codeWrong = {
    ok: false,
    attempted: true,
    reason: "code_wrong",
    message: "That code didn't match",
  } as const;

  if (/^\d{6}$/.test(submitted.code)) {
    if (!account.twoFactorSecret) return codeWrong;
    let secretBase32: string;
    try {
      secretBase32 = readTotpSecret(account.twoFactorSecret);
    } catch {
      return { ...codeWrong, reason: "stored_key_unreadable" };
    }
    return verifyToken(secretBase32, submitted.code)
      ? { ok: true, method: "authenticator" }
      : codeWrong;
  }

  const remaining = await consumeRecoveryCode(
    submitted.code,
    parseRecoveryCodes(account.twoFactorRecoveryCodes),
  );
  return remaining ? { ok: true, method: "recovery_code" } : codeWrong;
}

/** Read the two proof fields from a request body; null when it is not JSON. */
export async function readProofBody(
  req: NextRequest,
): Promise<{ currentPassword: string; code: string } | null> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return null;
  }
  const fields = (body ?? {}) as Record<string, unknown>;
  return {
    currentPassword:
      typeof fields.currentPassword === "string" ? fields.currentPassword : "",
    code: typeof fields.code === "string" ? fields.code.trim() : "",
  };
}
