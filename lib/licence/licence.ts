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
import { readEnv } from "@/lib/env";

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
  /**
   * Add-ons this licence pays for (founder ruling 17/12/2026: $99/month licence,
   * each add-on a fixed monthly price). Signed with the rest of the payload, so
   * an add-on cannot be added without Phill's key. Absent = no add-ons.
   */
  addons?: LicenceAddon[];
}

/** One paid add-on on a self-hosted licence. */
export interface LicenceAddon {
  /** The add-on key (`AddonSku`, e.g. "BOOKKEEPING"). */
  sku: string;
  /** ISO 8601 date-time the add-on is paid to. */
  expiresAt: string;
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

function isAddonList(v: unknown): v is LicenceAddon[] | undefined {
  if (v === undefined) return true;
  if (!Array.isArray(v)) return false;
  // Two entries for one add-on could disagree about its end date.
  if (new Set(v.map((a) => (a as LicenceAddon | null)?.sku)).size !== v.length) return false;
  return v.every(
    (a) =>
      !!a &&
      typeof a === "object" &&
      typeof (a as LicenceAddon).sku === "string" &&
      (a as LicenceAddon).sku.length > 0 &&
      typeof (a as LicenceAddon).expiresAt === "string" &&
      !Number.isNaN(Date.parse((a as LicenceAddon).expiresAt)),
  );
}

function isPayload(v: unknown): v is LicencePayload {
  if (!v || typeof v !== "object") return false;
  const p = v as Record<string, unknown>;
  return (
    isAddonList(p.addons) &&
    typeof p.licenceId === "string" &&
    p.licenceId.length > 0 &&
    typeof p.businessName === "string" &&
    typeof p.seats === "number" &&
    Number.isSafeInteger(p.seats) &&
    p.seats > 0 &&
    typeof p.expiresAt === "string" &&
    !Number.isNaN(Date.parse(p.expiresAt)) &&
    typeof p.plan === "string" &&
    p.plan.length > 0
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

/**
 * The details of a licence that carries a good signature, whether or not it has
 * ended; null for anything else, and always null without a public key.
 */
export function verifiedLicence(
  token: string,
  publicKey: KeyObject | string | null,
): LicencePayload | null {
  return evaluateLicence(token, publicKey).licence ?? null;
}

/** Licence enforcement applies only to self-hosted client copies. */
export function isLicenceEnforced(
  selfHosted: string | undefined = readEnv("SELF_HOSTED"),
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
  /** Defaults to the SELF_HOSTED setting. */
  selfHosted?: string;
  /** Defaults to the RESTOREASSIST_LICENCE setting. */
  licence?: string;
  now?: Date;
  publicKey?: KeyObject | string | null;
}

export function getLicenceStatus(
  opts: LicenceStatusOptions = testOptions ?? {},
): LicenceStatus {
  const selfHosted = "selfHosted" in opts ? opts.selfHosted : readEnv("SELF_HOSTED");
  if (!isLicenceEnforced(selfHosted)) return ALWAYS_WRITABLE;
  const now = opts.now ?? new Date();
  if (cached && now.getTime() - cached.checkedAt < RECHECK_INTERVAL_MS) {
    return cached.status;
  }
  const publicKey =
    opts.publicKey !== undefined ? opts.publicKey : LICENCE_PUBLIC_KEY_PEM || null;
  const licence = "licence" in opts ? opts.licence : readEnv("RESTOREASSIST_LICENCE");
  const status = evaluateLicence(licence, publicKey, now);
  cached = { status, checkedAt: now.getTime() };
  return status;
}

let testOptions: LicenceStatusOptions | null = null;

/**
 * Test hook: the options `getLicenceStatus()` uses when called with none, so a
 * test can drive callers (the add-on gate) that take no options. `null` restores
 * the environment. Tests only.
 */
export function setLicenceStatusOptionsForTest(
  opts: LicenceStatusOptions | null,
): void {
  testOptions = opts;
  cached = null;
}

/**
 * Self-hosted access to one add-on:
 *   active     paid up, or within GRACE_DAYS of its end: full use
 *   read_only  ended beyond grace, or the licence itself is read-only: what the
 *              add-on already holds can be opened and exported, no new work
 *   absent     the licence never carried it (or no valid licence): no access
 *
 * An add-on never outlives the licence: a read-only licence makes every add-on
 * read-only.
 */
export type LicenceAddonAccess = "active" | "read_only" | "absent";

export function licenceAddonAccess(
  status: LicenceStatus,
  sku: string,
  now: Date = new Date(),
): LicenceAddonAccess {
  const entry = status.licence?.addons?.find((a) => a.sku === sku);
  if (!entry) return "absent";
  if (!status.writable) return "read_only";
  const graceEnd = Date.parse(entry.expiresAt) + GRACE_DAYS * DAY_MS;
  return now.getTime() <= graceEnd ? "active" : "read_only";
}

/** Whether this copy enforces the licence (the test hook's setting, else SELF_HOSTED). */
export function isLicenceEnforcedNow(): boolean {
  return isLicenceEnforced(
    testOptions && "selfHosted" in testOptions ? testOptions.selfHosted : readEnv("SELF_HOSTED"),
  );
}

/** The `now` the current licence status was evaluated with (tests pin it). */
export function licenceNow(): Date {
  return testOptions?.now ?? new Date();
}

/** Test hook: forget the cached result. */
export function resetLicenceCache(): void {
  cached = null;
}

/**
 * Requests that stay allowed in read-only mode: every read except the
 * scheduled jobs and READ_ONLY_REFUSED_READS below, plus sign-in,
 * exports and the licence itself, so data is never locked away.
 */
const READ_ONLY_ALLOWED_PREFIXES = [
  "/api/auth/",
  "/api/licence",
  "/api/health",
];

/**
 * Requests that answer a POST but must pass in read-only mode, one entry per
 * route and method, matched exactly (`[name]` is one path segment).
 *
 * Exports only read what is already saved and answer it as a file: exporting
 * is always allowed (founder ruling 17/12/2026). The two Stripe webhooks record
 * payments that have already been made; each checks Stripe's signature itself
 * before it acts. No other webhook is listed, because the rest bring new work in.
 *
 * lib/licence/__tests__/read-only-exports.test.ts walks every route file and
 * fails when an export is missing here.
 */
export const READ_ONLY_ALLOWED_ROUTES: readonly string[] = [
  "POST /api/analytics/export",
  "POST /api/inspections/[id]/dispute-pack",
  "POST /api/inspections/[id]/sketches/pdf",
  "POST /api/inspections/[id]/sketches/scope-export",
  "POST /api/inspections/[id]/sketches/scope-narrative",
  "POST /api/reports/[id]/generate-detailed",
  "POST /api/reports/bulk-export-excel",
  "POST /api/reports/bulk-export-excel-list",
  "POST /api/reports/bulk-export-zip",
  "POST /api/webhooks/stripe",
  "POST /api/webhooks/stripe-connect",
];

const READ_ONLY_ALLOWED_PATTERNS = READ_ONLY_ALLOWED_ROUTES.map(
  (route) => new RegExp(`^${route.replace(/\[[^\]]+\]/g, "[^/]+")}$`),
);

/**
 * Scheduled jobs that still run in read-only mode: they look after data already
 * saved. Every other job brings in, sends or makes something, and jobs answer
 * GET, so each must be named here to pass.
 */
export const READ_ONLY_ALLOWED_CRONS: readonly string[] = [
  "cleanup",
  "cleanup-expired-files",
  "google-token-refresh",
  "media-cleanup",
  "prune-webhook-events",
  "storage-mirror",
  "storage-mirror-recovery",
  "storage-restore",
];
const CRON_PREFIX = "/api/cron/";

/**
 * Addresses that answer a GET only to start or finish connecting another
 * service. That is new work, so they are refused in read-only mode; what an
 * existing connection already brought in stays readable.
 * lib/licence/__tests__/read-only-reads.test.ts follows every GET and fails on
 * one that saves something and is neither listed here nor explained there.
 */
export const READ_ONLY_REFUSED_READS: readonly string[] = [
  "/api/integrations/oauth/[provider]/callback",
  "/api/oauth/google-drive/callback",
  "/api/oauth/google-drive/start",
  "/api/oauth/microsoft-onedrive/callback",
  "/api/oauth/microsoft-onedrive/start",
];
const READ_ONLY_REFUSED_PATTERNS = READ_ONLY_REFUSED_READS.map(
  (path) => new RegExp(`^${path.replace(/\[[^\]]+\]/g, "[^/]+")}/?$`),
);

export function isAllowedWhenReadOnly(method: string, pathname: string): boolean {
  if (pathname.startsWith(CRON_PREFIX)) {
    return READ_ONLY_ALLOWED_CRONS.includes(pathname.slice(CRON_PREFIX.length).replace(/\/$/, ""));
  }
  const m = method.toUpperCase();
  if (m === "GET" || m === "HEAD" || m === "OPTIONS") {
    return !READ_ONLY_REFUSED_PATTERNS.some((p) => p.test(pathname));
  }
  if (READ_ONLY_ALLOWED_PATTERNS.some((p) => p.test(`${m} ${pathname}`))) return true;
  return READ_ONLY_ALLOWED_PREFIXES.some((p) => pathname.startsWith(p));
}
