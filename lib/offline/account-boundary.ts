"use client";

import { OFFLINE_OWNER_HEADER, parseOfflineOwner, sameOfflineOwner, type OfflineOwner } from "./ownership";
import { DEVICE_IDENTITY_TTL_MS, forgetDeviceIdentity, loadDeviceIdentity, rememberDeviceIdentity, timesDeviceIdentityForgotten } from "./device-identity";
export type { OfflineOwner } from "./ownership";

export const OFFLINE_CONTEXT_EVENT = "restoreassist-offline-context";
/**
 * RA-9325 - for the session provider, which decides who is on screen.
 * SESSION_ENDED_EVENT: a sign-out on this page reached the server.
 * ACCOUNT_REFUSED_EVENT: the server refused the account on screen. `named` is
 * true when it named somebody else, false when it answered 401.
 */
export const SESSION_ENDED_EVENT = "restoreassist-session-ended";
export const ACCOUNT_REFUSED_EVENT = "restoreassist-account-refused";
const INVALIDATE_KEY = "restoreassist-offline-context-invalidated";
let sessionUserId: string | null = null;
// Who the page's session says is signed in, whether or not that has been verified.
// clearOfflineContext() clears sessionUserId, so a FAILED verification would
// otherwise make the page forget that a different account is signed in
// (RA-7877). Only setOfflineSession() and endOfflineSession() change this.
let declaredUserId: string | null = null;
// Another tab changed or ended the session (storage invalidation). From then on
// this tab does not know who is signed in, whatever declaredUserId still says,
// so no device copy may be used for anyone until the server verifies an account
// here (RA-7877). Cleared only by a verified owner or by endOfflineSession().
let identityUncertain = false;
let context: OfflineOwner | null = null;
// When the server last verified `context`, for resolveOfflineActor().
let verifiedAt = 0;
// Counts the times this tab stopped knowing that the same person is signed in
// (sign-out, another account or workspace, another tab's change). See beginCapture().
let identityEpoch = 0;
// The account the server last named in this sign-in. Unlike `context` it survives
// a refresh or a failed check, so a move to another workspace is still noticed
// (RA-7968). Forgotten whenever the sign-in itself ends.
let lastVerified: OfflineOwner | null = null;
let generation = 0;
let pending: Promise<OfflineOwner | null> | null = null;
let controller = new AbortController();

function changed() {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(OFFLINE_CONTEXT_EVENT));
}

export function announceSessionEnded() {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(SESSION_ENDED_EVENT));
}

function announceAccountRefused(named: boolean) {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(ACCOUNT_REFUSED_EVENT, { detail: { named } }));
  }
}

/** Call before sign-out; invalidates other tabs without sharing identity/data. */
export function clearOfflineContext(broadcast = true) {
  sessionUserId = null;
  generation++;
  context = null;
  pending = null;
  controller.abort();
  controller = new AbortController();
  if (broadcast && typeof window !== "undefined") {
    try { localStorage.setItem(INVALIDATE_KEY, `${Date.now()}:${Math.random()}`); } catch { /* storage can be disabled */ }
  }
  changed();
}

/**
 * Sign-out or sign-in as someone else: forget this tab's context AND the device
 * copy that lets a cold start open offline (RA-7877). clearOfflineContext alone
 * must not wipe it: the provider calls that on every session refresh, and a
 * refresh that fails offline must not strand a technician with no signal.
 */
export function endOfflineSession() {
  identityEpoch++;
  lastVerified = null;
  declaredUserId = null;
  identityUncertain = false;
  clearOfflineContext();
  void forgetDeviceIdentity();
}

export function setOfflineSession(userId: string | null) {
  if (declaredUserId !== null && declaredUserId !== userId) {
    identityEpoch++;
    lastVerified = null;
  }
  declaredUserId = userId;
  if (sessionUserId === userId) return;
  clearOfflineContext(sessionUserId !== null);
  sessionUserId = userId;
}

export function listenForOfflineInvalidation(): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key !== INVALIDATE_KEY) return;
    identityUncertain = true;
    identityEpoch++;
    lastVerified = null;
    clearOfflineContext(false);
  };
  window.addEventListener("storage", onStorage);
  return () => window.removeEventListener("storage", onStorage);
}

export function getOfflineOwner(): OfflineOwner | null {
  return context && context.userId === sessionUserId ? context : null;
}

/**
 * The session check named this account and business again, which is as good as
 * asking offline-context: the 12 hours start from here (RA-9325).
 */
export function renewOfflineOwner(userId: string, organizationId: string | null): void {
  const owner = getOfflineOwner();
  if (!owner || owner.userId !== userId || (owner.organizationId ?? null) !== organizationId) return;
  verifiedAt = Date.now();
  void rememberDeviceIdentity(owner);
}

// The business this page's content was fetched for, and its verified owner. A
// reading typed on that page is for that business's job, whatever business the
// person has moved to since (RA-9325). Undefined on a page tied to none.
let pageBusiness: string | null | undefined;
let pageOwner: OfflineOwner | null = null;

export function setPageBusiness(organizationId: string | null | undefined): void {
  pageBusiness = organizationId;
  pageOwner = null;
  keepPageOwner(getOfflineOwner());
}

function keepPageOwner(owner: OfflineOwner | null) {
  if (owner && pageBusiness !== undefined && (owner.organizationId ?? null) === pageBusiness) {
    pageOwner = owner;
  }
}

/** Verified recently enough to open this account's work on the device. */
export function offlineOwnerIsRecent(): boolean {
  return getOfflineOwner() !== null && Date.now() - verifiedAt < DEVICE_IDENTITY_TTL_MS;
}

/**
 * Who may START or LIST offline capture on this page right now. The one owner of
 * that rule (RA-7877):
 *   - an owner verified within DEVICE_IDENTITY_TTL_MS, else
 *   - the device copy, but never against a session this page already knows is
 *     someone else. A different account that is signed in but not yet verified
 *     (a failed or slow check) gets nothing, not the previous account's data.
 * A read that was overtaken by a wipe returns null (see loadDeviceIdentity).
 */
export async function resolveOfflineActor(): Promise<OfflineOwner | null> {
  return (await openOfflineDraft())?.owner ?? null;
}

/** One claim on the offline page: whose it is, and until when it may be begun. */
export interface OfflineDraft {
  owner: OfflineOwner;
  startBy: number;
  epoch: number;
  forgotten: number;
}

/** As resolveOfflineActor(), with what draftStanding() needs later. */
export async function openOfflineDraft(): Promise<OfflineDraft | null> {
  const draftFor = (owner: OfflineOwner, startBy: number): OfflineDraft => ({
    owner,
    startBy,
    epoch: identityEpoch,
    forgotten: timesDeviceIdentityForgotten(),
  });
  const verified = getOfflineOwner();
  if (verified && offlineOwnerIsRecent()) return draftFor(verified, verifiedAt + DEVICE_IDENTITY_TTL_MS);
  if (identityUncertain) return null;
  const known = declaredUserId;
  const copy = await loadDeviceIdentity();
  if (!copy) return null;
  const stored = copy.owner;
  if (known !== null && stored.userId !== known) return null;
  // The session may have changed while the copy was being read.
  if (declaredUserId !== known || identityUncertain) return null;
  return draftFor(stored, Date.parse(copy.expiresAt));
}

/**
 * May a claim somebody has STARTED typing still be shown and saved as theirs? The
 * 12 hours are on starting, so its age never matters here (RA-9325).
 *   - "theirs"   the same person, or nothing has been heard against it
 *   - "unknown"  another tab began a sign-out: hide it, but don't throw it away
 *   - "gone"     they signed out, or somebody else is here
 */
export function draftStanding(draft: OfflineDraft): "theirs" | "unknown" | "gone" {
  const verified = getOfflineOwner();
  if (verified) return sameOfflineOwner(verified, draft.owner) ? "theirs" : "gone";
  if (identityUncertain) return "unknown";
  if (declaredUserId !== null && declaredUserId !== draft.owner.userId) return "gone";
  return draft.epoch === identityEpoch && draft.forgotten === timesDeviceIdentityForgotten()
    ? "theirs"
    : "gone";
}

const VERIFY_FIRST = "Reconnect and verify your account before saving offline work. Existing work is preserved.";

/** As requireOfflineOwner(), for work that begins now: not after 12 hours unverified. */
export function requireRecentOfflineOwner(): OfflineOwner {
  const owner = requireOfflineOwner();
  if (!offlineOwnerIsRecent()) throw new Error(VERIFY_FIRST);
  return owner;
}

export function requireOfflineOwner(): OfflineOwner {
  const owner = getOfflineOwner();
  if (!owner) throw new Error(VERIFY_FIRST);
  return { ...owner };
}

/** Whose work a capture is, fixed when it starts. */
export interface CaptureOwner {
  owner: OfflineOwner | null;
  epoch: number;
  /** Begun more than 12 hours after the account was last verified (RA-9325). */
  late?: boolean;
}

/**
 * RA-7968 - call when a capture STARTS (file picked, first edit: see
 * useCaptureOwner), before any await, and pass the result to sendAs() and the queue. On a shared device the next person
 * can sign in while a slow upload is still out; the queue must then file the
 * work under the person who captured it, not whoever is signed in by then.
 */
export function beginCapture(): CaptureOwner {
  const current = getOfflineOwner();
  const moved = current !== null && pageBusiness !== undefined && (current.organizationId ?? null) !== pageBusiness;
  const owner = moved ? pageOwner : current;
  return {
    owner: owner ? { ...owner } : null,
    epoch: identityEpoch,
    // On a page of a business never verified here there is nobody to file it under.
    ...((current && !offlineOwnerIsRecent()) || (moved && !owner) ? { late: true } : {}),
  };
}

/**
 * RA-7968 - as beginCapture(), on a screen that holds one file at a time.
 * Choosing another file throws the held one away, so only its author may: null
 * means refused, and the held file stays.
 */
export function beginReplacement(held: CaptureOwner | null): CaptureOwner | null {
  return held && !isSameSignIn(held) ? null : beginCapture();
}

/** Not sent: the account signed in now is not the one that made the capture. */
export class CaptureAccountChangedError extends Error {
  constructor() {
    super("The account on this device changed before this was saved. It is still on this screen.");
    this.name = "CaptureAccountChangedError";
  }
}

/**
 * The account to store a capture under. While the sign-in is unchanged the
 * account must still be verified, as for any other offline save. Once it has
 * changed, only a capture that began under a verified account can be stored,
 * and only for that account.
 */
export function ownerForCapture(capture: CaptureOwner): OfflineOwner {
  // Verified again since, as the same account, makes it good.
  if (
    capture.late &&
    !(offlineOwnerIsRecent() && sameOfflineOwner(capture.owner, getOfflineOwner()))
  ) {
    throw new Error(VERIFY_FIRST);
  }
  if (capture.epoch === identityEpoch) {
    const current = requireOfflineOwner();
    return capture.owner ? { ...capture.owner } : current;
  }
  if (capture.owner) return { ...capture.owner };
  throw new CaptureAccountChangedError();
}

/** May this capture still be SENT from this page as the signed-in account? */
export function isSameSignIn(capture: CaptureOwner): boolean {
  return (
    capture.epoch === identityEpoch ||
    (capture.owner !== null && sameOfflineOwner(capture.owner, getOfflineOwner()))
  );
}

/**
 * RA-7968 - the one way a capture screen sends evidence live: a fetch that can
 * only post as the account that made the capture. It checks this page's sign-in,
 * then names that account so the server checks its own cookie on the same request.
 * Either refusal is a CaptureAccountChangedError, and nothing was processed.
 */
export function sendAs(capture: CaptureOwner): typeof fetch {
  return async (input, init) => {
    if (!isSameSignIn(capture)) throw new CaptureAccountChangedError();
    if (!capture.owner) return fetch(input, init);
    const headers = new Headers(init?.headers);
    headers.set(OFFLINE_OWNER_HEADER, encodeURIComponent(JSON.stringify(capture.owner)));
    const response = await fetch(input, { ...init, headers });
    // Preview mode and an ended trial seat send the paused header too, so ask for the code.
    if (response.headers?.get("x-restoreassist-offline-paused") === "1") {
      const body = await response.clone().json().catch(() => null);
      if (body?.error?.code === "OFFLINE_CONTEXT_CHANGED") throw new CaptureAccountChangedError();
    }
    return response;
  };
}

export function ownsOfflineEntry(entry: { owner?: OfflineOwner | null }): boolean {
  return sameOfflineOwner(parseOfflineOwner(entry.owner), getOfflineOwner());
}

/**
 * Never restore identity from storage or assign an owner to legacy rows.
 * (The device copy in device-identity.ts only lets the offline page START a
 * capture; it is never loaded into `context`, so no replay can use it.)
 */
export async function refreshOfflineOwner(): Promise<OfflineOwner | null> {
  if (!sessionUserId || typeof navigator === "undefined" || !navigator.onLine) return null;
  if (pending) return pending;
  const started = generation;
  const userId = sessionUserId;
  const attempt = (async () => {
    try {
      const response = await fetch("/api/auth/offline-context", { credentials: "same-origin", cache: "no-store", signal: controller.signal });
      if (generation !== started) return null;
      // A server fault, or no signal answered by our own service worker
      // (public/sw.js, a 503): nothing was said about who is signed in, so the
      // verified account may go on saving here (RA-9325).
      if (response.status >= 500) return null;
      const owner = response.ok ? parseOfflineOwner((await response.json()).owner) : null;
      if (generation !== started) return null;
      if (!owner || owner.userId !== userId) {
        // Only a definite answer ends anything: the server says this is not a
        // signed-in session (401), or it names someone else. "Too many requests"
        // or a malformed reply proves nothing about who is signed in, so the
        // verified account may go on saving here (RA-9325).
        if (response.status !== 401 && owner === null) return null;
        void forgetDeviceIdentity();
        clearOfflineContext();
        announceAccountRefused(owner !== null);
        return null;
      }
      if (context && !sameOfflineOwner(context, owner)) {
        // Refresh this tab's scope without cancelling another tab's verified
        // session. Every replay still rechecks its own scope with the server.
        clearOfflineContext(false);
        sessionUserId = userId;
      }
      if (lastVerified && !sameOfflineOwner(lastVerified, owner)) identityEpoch++;
      lastVerified = owner;
      const identityChanged = !sameOfflineOwner(context, owner);
      context = Object.freeze(owner);
      verifiedAt = Date.now();
      keepPageOwner(context);
      identityUncertain = false;
      void rememberDeviceIdentity(owner);
      if (identityChanged) changed();
      return context;
    } catch {
      // Offline data remains intact; replay still requires a fresh verification.
      return null;
    }
  })();
  pending = attempt;
  try { return await attempt; } finally { if (pending === attempt) pending = null; }
}

/** Server rechecks this restriction against the cookie on the SAME request. */
export async function offlineReplayOptions(owner: OfflineOwner | undefined): Promise<{ headers: Record<string, string>; signal: AbortSignal } | null> {
  if (!owner || !ownsOfflineEntry({ owner })) return null;
  const verified = await refreshOfflineOwner();
  if (!sameOfflineOwner(owner, verified) || !ownsOfflineEntry({ owner })) return null;
  return { headers: { [OFFLINE_OWNER_HEADER]: encodeURIComponent(JSON.stringify(owner)) }, signal: controller.signal };
}

/**
 * `beforeSend` runs after the account is verified and just before the request.
 * `onNotSent` runs on EVERY exit where the request was definitely not processed
 * after `beforeSend` ran: the account changed or the call was cancelled before
 * fetch was invoked, or the gate answered 401, 403 or "paused". A caller that
 * marked the send as attempted undoes the mark there, so a claim that was never
 * created is never held back as "might have been created". Once fetch has been
 * invoked, a lost answer or a late account change is uncertain and keeps the
 * mark (RA-7877).
 */
export async function fetchOfflineReplay(owner: OfflineOwner | undefined, url: string, init: RequestInit, beforeSend?: () => Promise<void>, onNotSent?: () => Promise<void>): Promise<Response | null> {
  if (!url.startsWith("/api/") || /[\\\u0000-\u0020]/.test(url) || url.includes("://")) return null;
  const options = await offlineReplayOptions(owner);
  if (!options) return null;
  let invoked = false;
  const notSent = () => onNotSent?.().catch(() => undefined);
  try {
    await beforeSend?.();
    if (!ownsOfflineEntry({ owner }) || options.signal.aborted) {
      await notSent();
      return null;
    }
    const headers = new Headers(init.headers);
    for (const [name, value] of Object.entries(options.headers)) headers.set(name, value);
    invoked = true;
    const response = await fetch(url, { ...init, credentials: "same-origin", headers, signal: options.signal });
    if (!ownsOfflineEntry({ owner })) return null;
    const paused = response.headers?.get("x-restoreassist-offline-paused") === "1";
    // The gate couldn't look the account up. Nothing was sent, and nothing was
    // said against the account, so it may go on saving here (RA-9325).
    if (paused && response.status >= 500) {
      await notSent();
      return null;
    }
    if (response.status === 401 || response.status === 403 || paused) {
      // A 401 is definite: no signed-in session. The device copy that opens
      // offline capture goes with it, even if the device drops offline before
      // any page can ask again (RA-7877).
      if (response.status === 401) void forgetDeviceIdentity();
      clearOfflineContext();
      if (response.status === 401) announceAccountRefused(false);
      await notSent();
      return null;
    }
    return response;
  } catch (error) {
    if (!invoked) {
      // beforeSend itself failed or was cancelled: nothing was sent.
      await notSent();
      if (options.signal.aborted || !ownsOfflineEntry({ owner })) return null;
      throw error;
    }
    if (options.signal.aborted || !ownsOfflineEntry({ owner })) return null;
    throw error;
  }
}

const flights = new Map<string, Promise<number>>();
/**
 * A caller normally joins the drain already running in this tab. `ownRun` waits
 * for that drain and then runs its own: a Retry changes an entry the running
 * drain has already read, so joining it would send nothing (RA-7968).
 */
export function withOfflineDrainLock(name: string, drain: () => Promise<number>, ownRun = false): Promise<number> {
  const existing = flights.get(name);
  if (existing) {
    return ownRun
      ? existing.catch(() => 0).then(() => withOfflineDrainLock(name, drain, true))
      : existing;
  }
  // Without a cross-tab lock, simultaneous tabs can replay a paid transcription.
  // Keep the work pending on older browsers instead of guessing at exclusivity.
  if (!navigator.locks?.request) return Promise.resolve(0);
  // A real browser calls the callback with the Lock object. Passing `drain`
  // itself handed that object to drainEvidenceQueueImpl(onlyId), which took it for
  // an entry id and skipped every queued photo (RA-7877).
  const flight = navigator.locks.request(name, { mode: "exclusive" }, () => drain())
    .finally(() => { flights.delete(name); });
  flights.set(name, flight);
  return flight;
}
