/**
 * RA-8776 - the not-yet-proven two-factor key.
 *
 * /setup used to write the new key over the live one, so an abandoned set up
 * broke (or an unattended screen replaced) a working second factor. The new key
 * now travels to the browser and back inside a sealed value instead: encrypted
 * and authenticated by the credential vault, bound to one user, and short-lived.
 * /enable opens it and is the only writer of `twoFactorSecret`.
 */

import { decrypt, encrypt } from "@/lib/credential-vault";

const PURPOSE = "two-factor-setup";
export const PENDING_TTL_MS = 10 * 60 * 1000;

// Exactly what the vault emits. The full 16-byte tag is demanded here because
// Node accepts a shorter GCM tag, which would make forgery far cheaper.
const SEALED_SHAPE = /^[0-9a-f]{32}:[0-9a-f]{32}:(?:[0-9a-f]{2}){1,512}$/;

export function sealPendingSecret(userId: string, secretBase32: string): string {
  return encrypt(
    JSON.stringify({
      purpose: PURPOSE,
      userId,
      secret: secretBase32,
      expiresAt: Date.now() + PENDING_TTL_MS,
    }),
  );
}

export type OpenedPending =
  | { ok: true; secretBase32: string }
  | { ok: false; reason: "pending_invalid" | "pending_expired" };

export function openPendingSecret(
  userId: string,
  sealed: unknown,
): OpenedPending {
  const invalid = { ok: false, reason: "pending_invalid" } as const;
  if (typeof sealed !== "string" || !SEALED_SHAPE.test(sealed)) return invalid;

  let value: Record<string, unknown> | null;
  try {
    value = JSON.parse(decrypt(sealed));
  } catch {
    return invalid;
  }
  if (
    !value ||
    value.purpose !== PURPOSE ||
    value.userId !== userId ||
    typeof value.secret !== "string" ||
    !value.secret ||
    typeof value.expiresAt !== "number"
  ) {
    return invalid;
  }
  if (Date.now() >= value.expiresAt) {
    return { ok: false, reason: "pending_expired" };
  }
  return { ok: true, secretBase32: value.secret };
}
