/**
 * Evidence Upload Queue — RA-1462
 *
 * IndexedDB-backed offline queue for photo / evidence uploads.
 *
 * Scope: when a contractor captures a photo while offline, the blob is
 * stored locally. When connectivity returns (online event or SW
 * Background Sync with tag "evidence-upload-sync"), the queue drains
 * against the existing POST /api/inspections/[id]/photos multipart endpoint.
 *
 * BROWSER ONLY — uses IndexedDB. All public functions guard against SSR.
 *
 * Sibling to lib/nir-sync-queue.ts (which handles inspection JSON writes).
 * Kept separate because photo uploads are multipart/form-data + File blobs,
 * incompatible with that module's JSON-payload queue schema.
 *
 * RA-1610: photos are compressed (downscale + WebP) before being written to
 * IndexedDB — see lib/image-compression.ts. This shrinks both the on-device
 * queue footprint and the eventual upload payload. Compression happens here,
 * before any chain-of-custody hash is computed by the caller, so the
 * cocoaSha256 the caller sends alongside the queued entry's bytes (see
 * cocoa-client.ts) stays consistent with what actually gets uploaded.
 *
 * RA-6997: the cocoaSha256 above is computed IN HERE, over the post-
 * compression bytes, not by the caller — the caller (CapturePhotoFab) only
 * ever has the pre-compression hash (computed at capture time for the direct
 * fast-path upload), and that hash would fail the server's mismatch check
 * against the compressed bytes this module actually queues and later
 * uploads. Capture-time metadata (caption/GPS/capturedAtUtc) is threaded
 * through too, so a queued upload carries the same custody fields the
 * direct path sends.
 */

import { getOfflineOwner, requireOfflineOwner, ownerForCapture, ownsOfflineEntry, fetchOfflineReplay, withOfflineDrainLock, type CaptureOwner, type OfflineOwner } from "@/lib/offline/account-boundary";
import { sameOfflineOwner } from "@/lib/offline/ownership";
import { changeQueueRow } from "@/lib/offline/queue-row";
import { notifySyncQueueChanged } from "@/lib/offline/sync-status-event";
import {
  FINISHED_JOB_STATUS,
  isFinishedJobResponse,
} from "@/lib/inspections/finished-job";

import { compressImageForUpload } from "./image-compression";
import { computeSha256 } from "./capture/cocoa-client";

// ─── CONSTANTS ────────────────────────────────────────────────────────────────

const DB_NAME = "ra-evidence-queue";
const DB_VERSION = 1;
const STORE = "uploads";

/** Active captures per verified owner; retained/foreign rows have a separate bound. */
const MAX_QUEUE_SIZE = 50;
// Keep headroom for retained evidence across account changes without deleting
// anyone's unsynced bytes. The device still has a hard row and byte budget.
const MAX_STORED_ENTRIES = 250;
const MAX_STORED_BYTES = 250 * 1024 * 1024;

const MAX_RETRY_COUNT = 5;

// ─── TYPES ────────────────────────────────────────────────────────────────────

export interface EvidenceQueueEntry {
  owner?: OfflineOwner;
  /** Stable client-side id — used for dedupe via Idempotency-Key header */
  id: string;
  inspectionId: string;
  blob: Blob;
  filename: string;
  mimeType: string;
  /** Optional EXIF-free location label (not GPS) */
  location?: string;
  /** ISO timestamp when queued */
  queuedAt: string;
  retryCount: number;
  /** Last HTTP response code, for an actionable recovery message. */
  lastStatus?: number;
  /** POST succeeded, but owner-scoped readback did not verify the photo. */
  readbackPending?: boolean;
  readbackStatus?: number;
  /** Server row id from a successful POST — used to verify before re-POST (RA-7862 B15). */
  serverPhotoId?: string;
  /**
   * RA-7877: when the first POST that could have reached the server was started,
   * by a drain or (RA-7968) by the screen before the photo was queued.
   * A lost answer (network error, 5xx) leaves no other trace, so past the
   * server's Idempotency-Key lifetime this is what makes the drain verify on the
   * listing instead of repeating the POST. Retry never clears it.
   */
  postAttemptedAt?: string;
  /**
   * RA-7968 - when the user, warned that this photo may already be on the job,
   * chose to send it anyway. It allows that send and its repeats for as long as
   * the server knows the key, and ends when the job refuses it as finished.
   */
  sendAnywayFrom?: string;
  /**
   * RA-7968 - the job was finished when this photo was sent. It is kept, but not
   * sent again or counted as waiting, until the user presses Retry.
   */
  finishedJobRefusal?: boolean;
  /**
   * RA-7968 - the job holds a photo that may be this one and nothing can tell
   * them apart. It waits until the user presses Retry, which sends it.
   */
  mayBeOnJob?: boolean;
  /** Direct photo POST retry: keep the original request's byte/field shape. */
  directRetry?: boolean;
  /** Exact hash field from the first direct request, if it included one. */
  directCocoaSha256?: string;
  /** RA-1610 — bytes before client-side compression, for telemetry */
  originalSize: number;
  /** RA-1610 — bytes actually queued (post-compression), for telemetry */
  compressedSize: number;
  /**
   * RA-6997 — chain-of-custody hash (rule 21), computed here over the
   * post-compression bytes actually stored in `blob`. Sent as `cocoaSha256`
   * on drain so the server's mismatch check passes against the bytes it
   * receives.
   */
  cocoaSha256: string;
  /** RA-6997 — optional capture-time metadata, carried through to drain. */
  caption?: string;
  photoStage?: string;
  gpsLat?: number;
  gpsLng?: number;
  capturedAtUtc?: string;
}

// ─── DATABASE ─────────────────────────────────────────────────────────────────

let _db: IDBDatabase | null = null;

function openDatabase(): Promise<IDBDatabase> {
  if (_db) return Promise.resolve(_db);
  if (typeof window === "undefined") {
    return Promise.reject(new Error("IndexedDB unavailable in server context"));
  }

  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);

    request.onupgradeneeded = (event) => {
      const db = (event.target as IDBOpenDBRequest).result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: "id" });
      }
    };

    request.onsuccess = () => {
      _db = request.result;
      resolve(_db);
    };

    request.onerror = () => reject(request.error);
  });
}

function generateId(): string {
  return `ev-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

/**
 * Swaps (or appends) the extension of the format the photo was re-encoded to.
 * Safari can return PNG when WebP is requested, so the name follows the bytes.
 */
function renameForFormat(filename: string, format: string): string {
  const dot = filename.lastIndexOf(".");
  const base = dot === -1 ? filename : filename.slice(0, dot);
  return `${base}.${format === "image/png" ? "png" : "webp"}`;
}

// ─── PUBLIC API ───────────────────────────────────────────────────────────────

/**
 * Queue an evidence blob for upload when connectivity returns. Compresses
 * (downscale + WebP, see lib/image-compression.ts) before writing to
 * IndexedDB — see RA-1610 note at the top of this file for why compression
 * runs before any custody hash the caller computes.
 *
 * Returns the entry id (also used as Idempotency-Key).
 *
 * Throws when this owner's active queue or the device storage budget is full.
 * Existing evidence is retained; callers keep the unsaved capture open.
 */
export async function queueEvidenceUpload(input: {
  inspectionId: string;
  blob: Blob;
  filename: string;
  mimeType: string;
  location?: string;
  /** RA-6997 — capture-time metadata, carried through to the eventual upload. */
  caption?: string;
  photoStage?: string;
  gps?: { lat: number; lng: number } | null;
  capturedAtUtc?: string;
  /** Same key as an uncertain direct POST, to make replay idempotent. */
  directRetryKey?: string;
  directCocoaSha256?: string;
  /**
   * RA-7968 - when the screen's own upload of this photo first started, if its
   * answer was lost. It may have arrived, so it counts as the first send.
   */
  liveSentAt?: string;
  /** RA-7968 - from beginCapture(); files the photo under who took it. */
  capturedBy?: CaptureOwner;
  /** RA-7968 - a live upload was refused because the job is finished. */
  finishedJobRefusal?: boolean;
  /**
   * RA-7877: a caller-chosen stable entry id, which is also the photo POST's
   * Idempotency-Key. Queuing the same id again does nothing (the entry may be
   * waiting) and, if it already uploaded, replays under the same key rather than
   * a new random one, so an interrupted hand-over cannot upload the photo twice.
   */
  id?: string;
}): Promise<string> {
  const owner = input.capturedBy
    ? ownerForCapture(input.capturedBy)
    : requireOfflineOwner();
  const accountChanged = () => !input.capturedBy && !ownsOfflineEntry({ owner });
  const db = await openDatabase();

  if (input.directRetryKey && !/^[\x21-\x7e]{8,255}$/.test(input.directRetryKey)) {
    throw new Error("Invalid photo retry key");
  }
  if (input.id !== undefined && !/^[\x21-\x7e]{8,255}$/.test(input.id)) {
    throw new Error("Invalid photo id");
  }
  const compressed = input.directRetryKey
    ? { blob: input.blob, originalSize: input.blob.size, compressedSize: input.blob.size, format: input.mimeType, skipped: true }
    : await compressImageForUpload(input.blob);

  // RA-6997: hash the bytes that will actually be uploaded (post-compression),
  // not the caller's pre-compression hash — see the RA-6997 module note above.
  const cocoaSha256 = await computeSha256(compressed.blob);

  if (accountChanged()) throw new Error("Offline account changed; photo was not overwritten");
  const entry: EvidenceQueueEntry = {
    owner,
    id: input.directRetryKey ?? input.id ?? generateId(),
    inspectionId: input.inspectionId,
    blob: compressed.blob,
    filename: compressed.skipped
      ? input.filename
      : renameForFormat(input.filename, compressed.format),
    mimeType: compressed.format,
    location: input.location,
    queuedAt: new Date().toISOString(),
    retryCount: 0,
    directRetry: Boolean(input.directRetryKey),
    directCocoaSha256: input.directCocoaSha256,
    postAttemptedAt: input.liveSentAt,
    finishedJobRefusal: input.finishedJobRefusal,
    originalSize: compressed.originalSize,
    compressedSize: compressed.compressedSize,
    cocoaSha256,
    caption: input.caption,
    photoStage: input.photoStage,
    gpsLat: input.gps?.lat,
    gpsLng: input.gps?.lng,
    capturedAtUtc: input.capturedAtUtc,
  };

  await new Promise<void>((resolve, reject) => {
    // Count and add in one write transaction: concurrent tabs cannot both
    // claim the last slot after independent readonly capacity checks.
    const tx = db.transaction(STORE, "readwrite");
    const store = tx.objectStore(STORE);
    let failure: Error | null = null;
    const refuse = (message: string) => { failure = new Error(message); tx.abort(); };
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(failure ?? tx.error);
    tx.onabort = () => reject(failure ?? tx.error ?? new Error("Photo was not saved; keep this capture open and retry"));
    const read = store.getAll() as IDBRequest<EvidenceQueueEntry[]>;
    read.onsuccess = () => {
      if (accountChanged()) return refuse("Offline account changed; photo was not overwritten");
      const entries = read.result;
      // A stable id this person already queued: nothing to add. Someone else's
      // row with that id is a different photo, so say this one was not kept.
      const queued = input.id === undefined ? undefined : entries.find((row) => row.id === input.id);
      if (queued && sameOfflineOwner(queued.owner, owner)) return;
      if (queued) return refuse("Another account's photo is already saved on this device under this id. This photo was not saved; keep it open and retry.");
      const active = entries.filter((row) => sameOfflineOwner(row.owner, owner) && row.retryCount < MAX_RETRY_COUNT && !isHeldBack(row)).length;
      // RA-7968: the limit is on photos waiting to be sent. One kept back is not.
      if (!isHeldBack(entry) && active >= MAX_QUEUE_SIZE) return refuse(`Evidence queue full (${MAX_QUEUE_SIZE}) — sync pending uploads before capturing more`);
      const storedBytes = entries.reduce((total, row) => total + (row.blob?.size ?? 0), 0);
      if (entries.length >= MAX_STORED_ENTRIES || storedBytes + entry.blob.size > MAX_STORED_BYTES) {
        return refuse("Device evidence storage is full. Existing photos are preserved; keep this capture open and reconnect to sync your account's uploads.");
      }
      store.add(entry);
    };
  });
  notifySyncQueueChanged();

  // Request Background Sync if supported (Chromium / Edge / Android)
  if ("serviceWorker" in navigator && "SyncManager" in window) {
    navigator.serviceWorker.ready
      .then((sw) =>
        // The DOM lib's SyncManager types are behind a flag — safe any-cast.
        (
          sw as unknown as {
            sync: { register: (tag: string) => Promise<void> };
          }
        ).sync.register("evidence-upload-sync"),
      )
      .catch(() => {
        /* SW not yet active, online event will still drain */
      });
  }

  return entry.id;
}

/** RA-7968 - kept, but not sent or counted as waiting, until the user retries. */
function isHeldBack(entry: EvidenceQueueEntry): boolean {
  return Boolean(entry.finishedJobRefusal || entry.mayBeOnJob);
}

async function countOwned(
  strict: boolean,
  include: (entry: EvidenceQueueEntry) => boolean,
): Promise<number> {
  if (typeof window === "undefined") return 0;
  try {
    const db = await openDatabase();
    return (await listAll(db)).filter((entry) => ownsOfflineEntry(entry) && include(entry)).length;
  } catch (error) {
    if (strict) throw error;
    return 0;
  }
}

/** Count pending evidence uploads — drives the "N pending" badge. */
export function getQueuedEvidenceCount(strict = false): Promise<number> {
  return countOwned(strict, (entry) => !isHeldBack(entry));
}

/** RA-7968 - photos kept back until the user acts on them. */
export function getFinishedJobEvidenceCount(strict = false): Promise<number> {
  return countOwned(strict, isHeldBack);
}

/** Owner-scoped, job-scoped pending entries. Never deletes failed evidence. */
export async function getQueuedEvidenceForInspection(inspectionId: string): Promise<EvidenceQueueEntry[]> {
  if (typeof window === "undefined") return [];
  if (!getOfflineOwner()) throw new Error("Verify your account to view saved device photos");
  const db = await openDatabase();
  return (await listAll(db)).filter((entry) =>
    entry.inspectionId === inspectionId && ownsOfflineEntry(entry),
  );
}

/** Restart an exhausted or held-back entry only after an explicit user retry. */
export async function retryQueuedEvidence(id: string, inspectionId: string): Promise<number> {
  const owner = requireOfflineOwner();
  if (!navigator.onLine) throw new Error("Reconnect before retrying this photo. The saved copy remains on this device.");
  if (!navigator.locks?.request) throw new Error("Automatic retry is unavailable in this browser. Save a backup and upload it from the job photo screen. The saved copy remains on this device.");
  const db = await openDatabase();
  const rows = await listAll(db);
  const entry = rows.find((row) => row.id === id && row.inspectionId === inspectionId && ownsOfflineEntry(row));
  if (!entry || !sameOfflineOwner(entry.owner, owner)) {
    throw new Error("Queued photo is unavailable for this account and job");
  }
  if (entry.retryCount >= MAX_RETRY_COUNT || isHeldBack(entry)) {
    const reset = await changeQueueRow<EvidenceQueueEntry>(db, STORE, id, (current) => {
      if (current.inspectionId !== inspectionId || !ownsOfflineEntry(current)) return undefined;
      return {
        ...current,
        retryCount: 0,
        lastStatus: undefined,
        finishedJobRefusal: undefined,
        // The user saw "may already be on the job" and chose to send. That does
        // not say whether the earlier send arrived, so its record stays; a photo
        // held by an older version of the app may have none.
        ...(current.mayBeOnJob
          ? {
              mayBeOnJob: undefined,
              readbackPending: undefined,
              postAttemptedAt: current.postAttemptedAt ?? current.queuedAt,
              sendAnywayFrom: new Date().toISOString(),
            }
          : {}),
      };
    });
    if (!reset) throw new Error("Account changed; queued photo was preserved");
    notifySyncQueueChanged();
  }
  return withOfflineDrainLock("ra-evidence-drain", () => drainEvidenceQueueImpl(id), true);
}

/**
 * Drain the evidence queue against POST /api/inspections/[id]/photos.
 * Called by the reconnect listener and by the SW Background Sync handler
 * (via postMessage → client).
 *
 * Returns the number of blobs successfully uploaded.
 */
export async function drainEvidenceQueue(): Promise<number> {
  if (typeof window === "undefined" || !navigator.onLine || !getOfflineOwner()) return 0;
  return withOfflineDrainLock("ra-evidence-drain", drainEvidenceQueueImpl);
}

type ListedPhoto = {
  id?: string;
  url?: string;
  cocoaSha256?: string | null;
  fileSize?: number | null;
};

/** `take` on GET /api/inspections/[id]/photos: a full page may hide this photo. */
const PHOTO_LISTING_CAP = 500;

function queuedEntryHash(entry: EvidenceQueueEntry): string | undefined {
  return entry.directRetry ? entry.directCocoaSha256 : entry.cocoaSha256;
}

/**
 * RA-7877: only the server's own photo id proves that THIS queued upload is on
 * the inspection. Identical bytes (same hash) prove only that a photo like it is
 * there, so a hash match never clears or removes a queued photo; it can only
 * stop the queue re-uploading (see photoHasQueuedBytes).
 */
function photoIsQueuedUpload(
  photo: ListedPhoto,
  entry: EvidenceQueueEntry,
): boolean {
  return Boolean(entry.serverPhotoId && photo.id === entry.serverPhotoId);
}

function photoHasQueuedBytes(
  photo: ListedPhoto,
  entry: EvidenceQueueEntry,
): boolean {
  const hash = queuedEntryHash(entry);
  return Boolean(hash && photo.cocoaSha256 === hash);
}

/**
 * RA-7968 - a direct upload that carried no hash. The server stores such a photo
 * with no hash and its exact size, which is all there is to look for it by.
 */
function hasOnlySizeToMatch(entry: EvidenceQueueEntry): boolean {
  return Boolean(
    entry.directRetry && !entry.directCocoaSha256 && !entry.serverPhotoId,
  );
}

function photoMayBeUnhashedUpload(
  photo: ListedPhoto,
  entry: EvidenceQueueEntry,
): boolean {
  if (photo.cocoaSha256) return false;
  return typeof photo.fileSize !== "number" || photo.fileSize === entry.blob.size;
}

function photoVisibleForQueuedEntry(
  photo: ListedPhoto,
  entry: EvidenceQueueEntry,
): boolean {
  const urlOk =
    typeof photo.url === "string" && Boolean(photo.url.trim());
  return urlOk && photoIsQueuedUpload(photo, entry);
}

/**
 * What the job's photo list says about a queued photo:
 *   on-job  - the server's own id for it is listed and it can be opened
 *   absent  - the list proves it is not there, so it can be sent
 *   held    - a photo that may be this one is there, and looking again cannot help
 *   unclear - the list does not settle it; look again, then the user decides
 * Only "absent" may be re-sent: past the Idempotency-Key lifetime a second POST
 * would insert a duplicate.
 */
function placeQueuedPhoto(
  entry: EvidenceQueueEntry,
  photos: ListedPhoto[],
): "on-job" | "absent" | "held" | "unclear" {
  if (photos.some((photo) => photoVisibleForQueuedEntry(photo, entry))) return "on-job";
  const fullPage = photos.length >= PHOTO_LISTING_CAP;
  if (hasOnlySizeToMatch(entry)) {
    return fullPage || photos.some((photo) => photoMayBeUnhashedUpload(photo, entry))
      ? "held"
      : "absent";
  }
  const cannotIdentify =
    !entry.serverPhotoId &&
    (!queuedEntryHash(entry) || photos.some((photo) => !("cocoaSha256" in photo)));
  const mayBeListed = photos.some(
    (photo) => photoIsQueuedUpload(photo, entry) || photoHasQueuedBytes(photo, entry),
  );
  return fullPage || cannotIdentify || mayBeListed ? "unclear" : "absent";
}

/** Looks for the photo on the job and acts on the answer. Only "absent" sends. */
async function settleOnJob(
  db: IDBDatabase,
  entry: EvidenceQueueEntry,
): Promise<"uploaded" | "offline" | "absent" | "kept"> {
  const readback = await fetchOfflineReplay(
    entry.owner,
    `/api/inspections/${entry.inspectionId}/photos`,
    { cache: "no-store" },
  );
  if (!readback) return "offline";
  const listing = readback.ok ? await readback.json().catch(() => null) : null;
  const place = Array.isArray(listing?.photos)
    ? placeQueuedPhoto(entry, listing.photos)
    : "unclear";
  if (place === "on-job") {
    await removeEntry(db, entry.id);
    return "uploaded";
  }
  if (place === "absent") return "absent";
  if (place === "held") {
    await changeEntry(db, entry.id, (current) => ({ ...current, mayBeOnJob: true }));
    return "kept";
  }
  // The user has seen the warning and pressed Retry: that send goes out, and so
  // may its repeats while the server still knows the key.
  if (!entry.readbackPending && !firstPostOutlivedItsKey(entry)) return "absent";
  await incrementRetry(db, entry.id, readback.status, "readback");
  return "kept";
}

async function drainEvidenceQueueImpl(onlyId?: string): Promise<number> {
  if (typeof window === "undefined" || !navigator.onLine) return 0;

  let db: IDBDatabase;
  try {
    db = await openDatabase();
  } catch {
    return 0;
  }

  const entries = await listAll(db);
  let uploaded = 0;

  for (const entry of entries) {
    if (onlyId && entry.id !== onlyId) continue;
    if (!ownsOfflineEntry(entry)) continue;
    if (entry.retryCount >= MAX_RETRY_COUNT) {
      // Preserve failed uploads for recovery; never delete unsynced evidence.
      continue;
    }
    if (isHeldBack(entry)) continue;
    // Before this send: a refusal below proves only that THIS send saved nothing.
    const sentEarlier = entry.postAttemptedAt !== undefined;

    try {
      // RA-7862 B15 — after POST succeeded but readback failed (or the
      // idempotency window expired), verify on the server listing before
      // sending another multipart POST that could duplicate the photo.
      // RA-8131 — a photo proven absent falls through to POST under the same key.
      // RA-7877 — the same holds when the first POST's answer was lost and the
      // server's key for it has expired.
      if (entry.readbackPending || entry.serverPhotoId || firstPostOutlivedItsKey(entry)) {
        const settled = await settleOnJob(db, entry);
        if (settled === "offline") break;
        if (settled === "uploaded") uploaded++;
        if (settled !== "absent") continue;
      }

      const form = new FormData();
      form.append(
        "file",
        new File([entry.blob], entry.filename, { type: entry.mimeType }),
      );
      if (entry.location !== undefined) form.append("location", entry.location);
      // Direct retries must preserve the original field order: the photo
      // route fingerprints ordered multipart entries as well as file bytes.
      if (entry.caption !== undefined)
        form.append("caption", entry.caption);
      // RA-6997 — carry custody + capture metadata through to the same
      // fields the direct upload path sends. Guarded: entries queued by an
      // older app version may predate cocoaSha256 and shouldn't send a
      // literal "undefined" string.
      if (entry.directRetry ? entry.directCocoaSha256 : entry.cocoaSha256) {
        form.append("cocoaSha256", entry.directRetry ? entry.directCocoaSha256! : entry.cocoaSha256);
      }
      if (entry.capturedAtUtc)
        form.append("capturedAtUtc", entry.capturedAtUtc);
      if (entry.photoStage !== undefined)
        form.append("photoStage", entry.photoStage);
      if (entry.gpsLat !== undefined)
        form.append("gpsLat", String(entry.gpsLat));
      if (entry.gpsLng !== undefined)
        form.append("gpsLng", String(entry.gpsLng));

      const response = await fetchOfflineReplay(
        entry.owner,
        `/api/inspections/${entry.inspectionId}/photos`,
        {
          method: "POST",
          body: form,
          // Endpoint accepts cookies for next-auth session; no explicit header needed.
          // Idempotency-Key is enforced server-side for multipart photo replay.
          headers: { "Idempotency-Key": entry.id },
          credentials: "same-origin",
        },
        sentEarlier ? undefined : () => stampFirstPost(db, entry.id, new Date().toISOString()),
        sentEarlier ? undefined : () => stampFirstPost(db, entry.id, undefined),
      );

      if (!response) break;
      if (response.ok) {
        // A successful POST or idempotent replay is not proof that the photo
        // can be reopened. Keep local bytes until this owner can read it from
        // the same inspection's listing, including a usable signed URL.
        const posted = await response.json().catch(() => null);
        const photoId = posted?.photo?.id;
        if (typeof photoId !== "string" || !photoId) {
          // A malformed success response is uncertain for this row, but must
          // not hold later photos hostage in the same queue drain.
          await incrementRetry(db, entry.id, undefined, "readback");
          continue;
        }
        const readback = await fetchOfflineReplay(entry.owner, `/api/inspections/${entry.inspectionId}/photos`, { cache: "no-store" });
        if (!readback) break;
        const listing = readback.ok ? await readback.json().catch(() => null) : null;
        if (
          !Array.isArray(listing?.photos) ||
          !listing.photos.some((photo: ListedPhoto) =>
            photoVisibleForQueuedEntry(photo, { ...entry, serverPhotoId: photoId }),
          )
        ) {
          await incrementRetry(db, entry.id, readback.status, "readback", photoId);
          continue;
        }
        await removeEntry(db, entry.id);
        uploaded++;
      } else if (await isFinishedJobResponse(response)) {
        // RA-7968 - refused before anything was saved, so this send left nothing
        // behind. An earlier one might have: then the stamp stays, and Retry
        // looks for the photo on the job before sending it again.
        await changeEntry(db, entry.id, (current) => ({
          ...current,
          finishedJobRefusal: true,
          lastStatus: FINISHED_JOB_STATUS,
          sendAnywayFrom: undefined,
          postAttemptedAt: sentEarlier ? current.postAttemptedAt : undefined,
        }));
      } else if (response.status === 413) {
        // Keep the bytes; a user can recover the original file.
        await incrementRetry(db, entry.id, response.status);
      } else {
        await incrementRetry(db, entry.id, response.status);
      }
    } catch {
      // Network error — still offline or intermittent. Retry next reconnect.
      if (ownsOfflineEntry(entry)) await incrementRetry(db, entry.id);
    }
  }

  return uploaded;
}

/**
 * Initialise the reconnect listener. Call once from the root offline provider.
 * Returns a cleanup function for useEffect.
 */
export function initEvidenceSyncOnReconnect(): () => void {
  if (typeof window === "undefined") return () => {};

  const handler = () => {
    drainEvidenceQueue().catch((err) =>
      console.warn("[Evidence] Queue drain failed:", err),
    );
  };

  window.addEventListener("online", handler);

  // Listen for Background Sync messages from the service worker.
  // SW posts { type: "NIR_SYNC_TRIGGER", tag } when a sync event fires;
  // only drain when the tag matches evidence uploads.
  const swMessageHandler = (event: MessageEvent) => {
    if (
      event.data?.type === "NIR_SYNC_TRIGGER" &&
      event.data?.tag === "evidence-upload-sync"
    ) {
      handler();
    }
  };
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.addEventListener("message", swMessageHandler);
  }

  // Drain immediately if already online (e.g. page load after SW install)
  if (navigator.onLine) handler();

  return () => {
    window.removeEventListener("online", handler);
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.removeEventListener("message", swMessageHandler);
    }
  };
}

// ─── INTERNAL HELPERS ─────────────────────────────────────────────────────────

function listAll(db: IDBDatabase): Promise<EvidenceQueueEntry[]> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readonly");
    const req = tx.objectStore(STORE).getAll() as IDBRequest<
      EvidenceQueueEntry[]
    >;
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** Changes the row as it is now, never a copy read before a request went out. */
async function changeEntry(
  db: IDBDatabase,
  id: string,
  decide: (current: EvidenceQueueEntry) => EvidenceQueueEntry | "delete",
): Promise<boolean> {
  const changed = await changeQueueRow(db, STORE, id, decide);
  notifySyncQueueChanged();
  return changed;
}

async function removeEntry(db: IDBDatabase, id: string): Promise<void> {
  await changeEntry(db, id, () => "delete");
}

/** Set just before the first POST, and taken back when it was never processed. */
async function stampFirstPost(
  db: IDBDatabase,
  id: string,
  postAttemptedAt: string | undefined,
): Promise<void> {
  const kept = await changeEntry(db, id, (current) => ({ ...current, postAttemptedAt }));
  if (!kept) throw new Error("This photo is no longer waiting to be sent");
}

/** Mirrors the server's Idempotency-Key lifetime (lib/idempotency.ts TTL_MS). */
const POST_KEY_WINDOW_MS = 24 * 60 * 60 * 1000;

/**
 * A first POST was started so long ago that repeating it could save a second
 * photo. Once the user has chosen to send anyway, only the sends since then count.
 */
function firstPostOutlivedItsKey(entry: EvidenceQueueEntry): boolean {
  const from = entry.sendAnywayFrom ?? entry.postAttemptedAt;
  if (from === undefined) return false;
  const first = Date.parse(from);
  return !Number.isFinite(first) || Date.now() - first > POST_KEY_WINDOW_MS;
}

/**
 * RA-7968 - a photo that may be on the job and still cannot be settled after the
 * last look-up waits for the user, whose Retry then sends it.
 */
async function incrementRetry(
  db: IDBDatabase,
  id: string,
  status?: number,
  stage: "upload" | "readback" = "upload",
  serverPhotoId?: string,
): Promise<void> {
  await changeEntry(db, id, (current) => {
    const retryCount = current.retryCount + 1;
    const readback = stage === "readback";
    return {
      ...current,
      retryCount,
      lastStatus: readback ? undefined : status,
      readbackPending: readback || Boolean(current.readbackPending),
      readbackStatus: readback ? status : current.readbackStatus,
      serverPhotoId: serverPhotoId ?? current.serverPhotoId,
      ...(readback && retryCount >= MAX_RETRY_COUNT ? { mayBeOnJob: true } : {}),
    };
  });
}
