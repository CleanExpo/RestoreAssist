/**
 * RestoreAssist licence for self-hosted client copies (founder ruling 17/12/2026).
 *
 * Every client runs their own copy in their own account; Phill's income is the
 * licence. A licence is checked OFFLINE on the client's own server: it is a
 * payload signed with Phill's Ed25519 private key and verified here with the
 * matching public key. Nothing about the client's jobs or clients is ever sent
 * anywhere to check it.
 *
 * Enforced only when SELF_HOSTED=true, so the current shared deployment is
 * unchanged.
 *
 * States:
 *   valid      licence signed, not expired
 *   grace      expired less than GRACE_DAYS ago: full use, with a reminder banner
 *   read_only  expired beyond grace, missing, unsigned or tampered: data can always
 *              be opened, printed and exported, never locked away; no new work
 *
 * Key custody: the PRIVATE signing key is generated and held by Phill, never by
 * an agent and never in this repository. LICENCE_PUBLIC_KEY_PEM below is empty
 * until Phill supplies the public half; until then every self-hosted copy
 * reports `read_only` with a clear "licence key not configured" reason.
 */

import { createPublicKey, verify, type KeyObject } from "node:crypto";

export const LICENCE_PREFIX = "RA1";
export const GRACE_DAYS = 14;
export const RECHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Phill's licence-signing public key (PEM, Ed25519). Empty until supplied by Phill. */
export const LICENCE_PUBLIC_KEY_PEM = "";

export interface LicencePayload {
  licenceId: string;
  businessName: string;
  seats: number;
  /** ISO 8601 date-time. */
  expiresAt: string;
  plan: string;
}

export type LicenceState = "valid" | "grace" | "read_only";

export interface LicenceStatus {
  state: LicenceState;
  /** True only when new work may be created. */
  writable: boolean;
  /** Plain-English line for the banner and the start-up log. */
  message: string;
  licence?: LicencePayload;
  /** Days left before read-only, during grace. */
  graceDaysLeft?: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function b64urlDecode(s: string): Buffer {
  return Buffer.from(s, "base64url");
}

function isPayload(v: unknown): v is LicencePayload {
  if (!v || typeof v !== "object") return false;
  const p = v as Record<string, unknown>;
  return (
    typeof p.licenceId === "string" &&
    p.licenceId.length > 0 &&
    typeof p.businessName === "string" &&
    typeof p.seats === "number" &&
    Number.isInteger(p.seats) &&
    p.seats > 0 &&
    typeof p.expiresAt === "string" &&
    !Number.isNaN(Date.parse(p.expiresAt)) &&
    typeof p.plan === "string"
  );
}

function readOnly(message: string): LicenceStatus {
  return { state: "read_only", writable: false, message };
}

/**
 * Verify a licence string and work out its state at `now`. Pure apart from the
 * signature check; never throws on bad input.
 */
export function evaluateLicence(
  token: string | undefined | null,
  publicKey: KeyObject | string | null,
  now: Date = new Date(),
): LicenceStatus {
  if (!publicKey) {
    return readOnly(
      "Licence key not configured in this release. Contact RestoreAssist support. Your data can still be viewed and exported.",
    );
  }
  const raw = token?.trim();
  if (!raw) {
    return readOnly(
      "No RestoreAssist licence found. Add your licence in the RESTOREASSIST_LICENCE setting. Your data can still be viewed and exported.",
    );
  }

  const parts = raw.split(".");
  if (parts.length !== 3 || parts[0] !== LICENCE_PREFIX) {
    return readOnly("The RestoreAssist licence is not in the expected format. Paste it again exactly as sent.");
  }

  let key: KeyObject;
  try {
    key = typeof publicKey === "string" ? createPublicKey(publicKey) : publicKey;
  } catch {
    return readOnly("Licence key not configured correctly in this release. Contact RestoreAssist support.");
  }

  const signed = Buffer.from(`${parts[0]}.${parts[1]}`);
  let ok = false;
  try {
    ok = verify(null, signed, key, b64urlDecode(parts[2]));
  } catch {
    ok = false;
  }
  if (!ok) {
    return readOnly("The RestoreAssist licence could not be verified. It may have been changed. Paste it again exactly as sent.");
  }

  let payload: unknown;
  try {
    payload = JSON.parse(b64urlDecode(parts[1]).toString("utf8"));
  } catch {
    return readOnly("The RestoreAssist licence could not be read.");
  }
  if (!isPayload(payload)) {
    return readOnly("The RestoreAssist licence is missing required details.");
  }

  const expiry = Date.parse(payload.expiresAt);
  const nowMs = now.getTime();
  if (nowMs <= expiry) {
    return {
      state: "valid",
      writable: true,
      message: `Licensed to ${payload.businessName} until ${payload.expiresAt.slice(0, 10)}.`,
      licence: payload,
    };
  }

  const graceEnd = expiry + GRACE_DAYS * DAY_MS;
  if (nowMs <= graceEnd) {
    const graceDaysLeft = Math.max(0, Math.ceil((graceEnd - nowMs) / DAY_MS));
    return {
      state: "grace",
      writable: true,
      message: `Your RestoreAssist licence ended on ${payload.expiresAt.slice(0, 10)}. Renew within ${graceDaysLeft} day${graceDaysLeft === 1 ? "" : "s"} to keep creating new jobs.`,
      licence: payload,
      graceDaysLeft,
    };
  }

  return {
    state: "read_only",
    writable: false,
    message: `Your RestoreAssist licence ended on ${payload.expiresAt.slice(0, 10)}. RestoreAssist is read-only until it is renewed. You can still view, print and export everything.`,
    licence: payload,
  };
}

/** Licence enforcement applies only to self-hosted client copies. */
export function isLicenceEnforced(
  selfHosted: string | undefined = process.env.SELF_HOSTED,
): boolean {
  return selfHosted === "true";
}

const ALWAYS_WRITABLE: LicenceStatus = {
  state: "valid",
  writable: true,
  message: "Licence checks apply to self-hosted copies only.",
};

let cached: { status: LicenceStatus; checkedAt: number } | null = null;

/**
 * Current licence status, re-verified at most once per RECHECK_INTERVAL_MS
 * (start-up plus daily). Shared deployment: always writable.
 */
export interface LicenceStatusOptions {
  /** Defaults to process.env.SELF_HOSTED. */
  selfHosted?: string;
  /** Defaults to process.env.RESTOREASSIST_LICENCE. */
  licence?: string;
  now?: Date;
  publicKey?: KeyObject | string | null;
}

export function getLicenceStatus(opts: LicenceStatusOptions = {}): LicenceStatus {
  const selfHosted = "selfHosted" in opts ? opts.selfHosted : process.env.SELF_HOSTED;
  if (!isLicenceEnforced(selfHosted)) return ALWAYS_WRITABLE;
  const now = opts.now ?? new Date();
  if (cached && now.getTime() - cached.checkedAt < RECHECK_INTERVAL_MS) {
    return cached.status;
  }
  const publicKey =
    opts.publicKey !== undefined ? opts.publicKey : LICENCE_PUBLIC_KEY_PEM || null;
  const licence = "licence" in opts ? opts.licence : process.env.RESTOREASSIST_LICENCE;
  const status = evaluateLicence(licence, publicKey, now);
  cached = { status, checkedAt: now.getTime() };
  return status;
}

/** Test hook: forget the cached result. */
export function resetLicenceCache(): void {
  cached = null;
}

/**
 * Requests that stay allowed in read-only mode: every read, plus sign-in,
 * exports and the licence itself, so data is never locked away.
 */
const READ_ONLY_ALLOWED_PREFIXES = [
  "/api/auth/",
  "/api/licence",
  "/api/export",
  "/api/health",
];

export function isAllowedWhenReadOnly(method: string, pathname: string): boolean {
  const m = method.toUpperCase();
  if (m === "GET" || m === "HEAD" || m === "OPTIONS") return true;
  if (/\/export(\/|$|-)/.test(pathname)) return true;
  return READ_ONLY_ALLOWED_PREFIXES.some((p) => pathname.startsWith(p));
}
