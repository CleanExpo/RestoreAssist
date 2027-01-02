/**
 * RA-7877 — the device remembers who last signed in online, for a short time,
 * so the offline page can open a cold start with no signal.
 *
 * This is a restriction, never a grant. The copy holds no credential and no
 * session. It only decides whether this device may START capturing offline,
 * and for whom. Every queued item is replayed through fetchOfflineReplay():
 * the server compares the saved owner with the live session on that very
 * request (proxy.ts -> guardOfflineReplay) and refuses a mismatch, so a
 * changed or forged copy cannot reach another account's data.
 *
 * Lifetime rules:
 *   - written only after the server has verified the owner (refreshOfflineOwner,
 *     confirmDeviceIdentityOnline)
 *   - wiped on sign-out and sign-in as someone else (endOfflineSession) and on a
 *     definite 401 from the server (here, and from a replay in account-boundary).
 *     With no row stored, next-auth naming no user counts as that 401 (RA-8859).
 *     NOT wiped by a failed or offline refresh: that is exactly when the copy is
 *     needed
 *   - expires after DEVICE_IDENTITY_TTL_MS; an expired copy is refused and
 *     removed. Expiry gates STARTING a capture only: work already queued is
 *     never deleted because the copy expired.
 *
 * One owner of ordering: every wipe bumps `epoch` before it is queued, and every
 * write remembers the epoch it was asked under and is dropped if a wipe came
 * between. So a slow response that started under one account can never put that
 * account back after it signed out.
 */
import { storeOperation, type StoreSpec } from "./idb-store";
import { parseOfflineOwner, type OfflineOwner } from "./ownership";

/** Short by design: a lost phone stops opening offline capture after this. */
export const DEVICE_IDENTITY_TTL_MS = 12 * 60 * 60 * 1000;

const SPEC: StoreSpec = { db: "ra-offline-identity", version: 1, store: "identity", keyPath: "key" };
const KEY = "device";

export interface DeviceIdentity {
  owner: OfflineOwner;
  /** ISO time the server last verified this owner. */
  verifiedAt: string;
  /** ISO time after which the copy is refused. */
  expiresAt: string;
}

/** Pure: the only expiry rule. A missing or malformed copy is unusable. */
export function usableDeviceIdentity(value: unknown, now = Date.now()): DeviceIdentity | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  const owner = parseOfflineOwner(row.owner);
  if (!owner || typeof row.verifiedAt !== "string" || typeof row.expiresAt !== "string") return null;
  const expires = Date.parse(row.expiresAt);
  const verified = Date.parse(row.verifiedAt);
  if (!Number.isFinite(expires) || !Number.isFinite(verified)) return null;
  // A copy dated in the future, or living longer than the rule allows, was not
  // written by this module.
  if (verified > now + 60_000 || expires - verified > DEVICE_IDENTITY_TTL_MS) return null;
  if (expires <= now) return null;
  return { owner, verifiedAt: row.verifiedAt, expiresAt: row.expiresAt };
}

let epoch = 0;

// Writes and wipes run in call order.
let chain: Promise<unknown> = Promise.resolve();
function inOrder<T>(job: () => Promise<T>): Promise<T> {
  const next = chain.then(job, job);
  chain = next.catch(() => undefined);
  return next;
}

export function rememberDeviceIdentity(owner: OfflineOwner, now = Date.now()): Promise<void> {
  if (typeof indexedDB === "undefined") return Promise.resolve();
  const askedUnder = epoch;
  const value = {
    key: KEY,
    owner,
    verifiedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + DEVICE_IDENTITY_TTL_MS).toISOString(),
  };
  return inOrder(async () => {
    if (askedUnder !== epoch) return; // a wipe came after this was asked
    await storeOperation(SPEC, "readwrite", (s) => s.put(value));
  }).then(() => undefined, () => undefined);
}

export function forgetDeviceIdentity(): Promise<void> {
  epoch++; // synchronous: from this line on, older writes and answers are stale
  if (typeof indexedDB === "undefined") return Promise.resolve();
  return inOrder(() => storeOperation(SPEC, "readwrite", (s) => s.delete(KEY))).then(() => undefined, () => undefined);
}

/** Returns the usable copy, or null. An expired or malformed copy is removed. */
export async function loadDeviceIdentity(now = Date.now()): Promise<DeviceIdentity | null> {
  if (typeof indexedDB === "undefined") return null;
  const askedUnder = epoch;
  let stored: unknown;
  try {
    stored = await inOrder(() => storeOperation(SPEC, "readonly", (s) => s.get(KEY)));
  } catch {
    return null;
  }
  // A wipe came while this was being read: the row it saw is no longer the truth.
  if (askedUnder !== epoch) return null;
  const usable = usableDeviceIdentity(stored, now);
  if (!usable && stored !== undefined) await forgetDeviceIdentity();
  return usable;
}

/** True only when the store was read and held no row. A failed read is not an empty one. */
async function holdsNoRow(): Promise<boolean> {
  try {
    return (await inOrder(() => storeOperation(SPEC, "readonly", (s) => s.get(KEY)))) === undefined;
  } catch {
    return false;
  }
}

/**
 * True only for the replies next-auth's session endpoint gives when it names no
 * user: 200 with `{}`, or with `expires` alone once a session is revoked or past
 * its lifetime. It is the session check /api/auth/offline-context answers 401
 * on. Any other reply proves nothing, so offline-context is asked.
 */
async function nobodySignedIn(): Promise<boolean> {
  const response = await fetch("/api/auth/session", { credentials: "same-origin", cache: "no-store" });
  const body = await response.json().catch(() => null);
  if (response.status !== 200 || typeof body !== "object" || body === null || Array.isArray(body)) return false;
  return Object.entries(body).every(([key, value]) => key === "expires" && typeof value === "string");
}

/**
 * Online only: ask the server who is signed in, and make the device copy say
 * exactly that. A 401 is definite (signed out or expired elsewhere): the copy is
 * removed. A named owner replaces whatever was stored, so a copy left by another
 * account can never be shown to this one. Any other outcome, including no
 * network, proves nothing and leaves the copy alone. An answer that arrives after
 * a sign-out (the epoch moved while the request was open) is discarded.
 *
 * RA-8859: with nothing stored and nobody signed in there is nothing to remove or
 * write, so offline-context is not asked: its 401 is a console error on every
 * public page. A stored row, or a store that cannot be read, is always asked.
 */
export async function confirmDeviceIdentityOnline(): Promise<void> {
  if (typeof navigator === "undefined" || !navigator.onLine || typeof indexedDB === "undefined") return;
  const askedUnder = epoch;
  try {
    const nobody = (await holdsNoRow()) && (await nobodySignedIn());
    if (askedUnder !== epoch) return;
    if (nobody) {
      await forgetDeviceIdentity(); // as after a 401: older answers are now stale
      return;
    }
    const response = await fetch("/api/auth/offline-context", { credentials: "same-origin", cache: "no-store" });
    // Read on every exit: an unread reply keeps the request open. Not awaited
    // here, so a 401 removes the copy without waiting for the body.
    const reply = response.json().catch(() => null);
    if (askedUnder !== epoch) return;
    if (response.status === 401) {
      await forgetDeviceIdentity();
      return;
    }
    if (!response.ok) return;
    const owner = parseOfflineOwner((await reply)?.owner);
    if (owner && askedUnder === epoch) await rememberDeviceIdentity(owner);
  } catch {
    /* offline or unreachable: keep the copy */
  }
}

/** How long a weak signal may hold up what this device already has. */
const CONFIRM_WAIT_MS = 4000;

/**
 * Ask the server who this device is for, then run `apply`. On a weak signal it
 * runs without the answer, and again once it comes: a late no is still obeyed.
 */
export async function afterDeviceIdentity(isCurrent: () => boolean, apply: () => Promise<void>): Promise<void> {
  const asked = confirmDeviceIdentityOnline().then(() => true);
  const answered = await Promise.race([
    asked,
    new Promise<false>((resolve) => setTimeout(() => resolve(false), CONFIRM_WAIT_MS)),
  ]);
  if (!isCurrent()) return;
  await apply();
  if (!answered) void asked.then(() => (isCurrent() ? apply() : undefined));
}
