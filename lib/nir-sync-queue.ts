/**
 * NIR Sync Queue — IndexedDB-Backed Offline Write Queue
 *
 * Implements the offline-first sync requirement from nir-field-reality-spec.ts:
 *   OFFLINE_REQUIREMENTS.fullOfflineCapability
 *   OFFLINE_REQUIREMENTS.syncStatusIndicator
 *
 * Architecture:
 *   - Writes are queued in IndexedDB when offline or when an API call fails
 *   - Queue is drained automatically on reconnect via the 'online' event
 *   - Background Sync API used as primary drain trigger (Chromium)
 *   - 'online' event listener provides Safari/Firefox fallback
 *   - Last-write-wins conflict resolution for non-conflicting fields
 *
 * BROWSER ONLY: This module uses IndexedDB and is not compatible with
 * Node.js server-side rendering. All public functions guard against SSR.
 */

import { TAKEN_AT_HEADER } from "@/lib/offline/captured-at";
import {
  clockOffsetNow,
  captureMoment,
  ReadingTimeUncertainError,
  ServerTimeUnavailableError,
  takenAtOnServer,
  type CaptureMoment,
} from "@/lib/offline/device-clock";
import { getOfflineOwner, requireOfflineOwner, ownerForCapture, ownsOfflineEntry, fetchOfflineReplay, withOfflineDrainLock, resolveOfflineActor, type CaptureOwner, type OfflineOwner } from "@/lib/offline/account-boundary";

import { sameOfflineOwner } from "@/lib/offline/ownership";
import { changeQueueRow } from "@/lib/offline/queue-row";
import { notifySyncQueueChanged } from "@/lib/offline/sync-status-event";
import { sanitizeString } from "@/lib/sanitize";
import {
  FINISHED_JOB_STATUS,
  isFinishedJobResponse,
} from "@/lib/inspections/finished-job";
import toast from "react-hot-toast";
import {
  FLOOR_REVISION_HEADER,
  isFloorRevisionConflict,
  readFloorRevision,
} from "@/lib/sketch/floor-revision";

// ─── CONSTANTS ────────────────────────────────────────────────────────────────

const DB_NAME = "nir-offline-queue";
const DB_VERSION = 1;
const QUEUE_STORE = "sync-queue";
const CONFLICT_STORE = "sync-conflicts";

const MAX_RETRY_COUNT = 5;
// RA-1762 — sketch saves represent potentially 30+ minutes of irrecoverable
// canvas work; permanently failing them after 48s of retries (the default
// MAX_RETRY_COUNT) is unacceptable. Use a much higher cap
// for sketches; per-type overrides live in `getMaxRetryCount` below.
const SKETCH_SAVE_MAX_RETRY_COUNT = 1000; // ~effectively unlimited

function getMaxRetryCount(type: QueueEntryType): number {
  if (type === "sketch-save") return SKETCH_SAVE_MAX_RETRY_COUNT;
  return MAX_RETRY_COUNT;
}

// ─── TYPES ────────────────────────────────────────────────────────────────────

export type SyncStatus =
  | "SYNCED"
  | "PENDING_SYNC"
  | "SYNC_CONFLICT"
  | "OFFLINE";

/**
 * RA-1767 — adding a new entry type does NOT require bumping NIR_VERSION
 * in `public/sw.js`. The drain runs in this file (client-side), the SW
 * only fires the NIR_SYNC_TRIGGER message. Bumping NIR_VERSION invalidates
 * the cached app shell for every offline user — see the warning at the
 * top of `public/sw.js` for the full list of when (and when not) to bump.
 */
export type QueueEntryType =
  | "inspection-create"
  | "inspection-update"
  | "inspection-submit"
  | "moisture-reading"
  | "photo-upload"
  | "environmental-data"
  | "scope-item"
  // RA-1762 — sketch canvas saves. Coalesced by (inspectionId, floorNumber)
  // at enqueue time so rapid offline edits don't blow the IDB quota.
  | "sketch-save";

/**
 * RA-1762 — payload shape for `"sketch-save"` queue entries. The
 * server endpoint (`POST /api/inspections/[id]/sketches`) already
 * upserts by `(inspectionId, floorNumber)` so the drain is idempotent.
 * `clientUpdatedAt` is sent as the `x-client-updated-at` header on
 * drain so the server can reject stale payloads (409 + `{stale:true}`)
 * that would otherwise clobber a fresher online save.
 */
export interface SketchSavePayload {
  floorNumber: number;
  floorLabel: string;
  sketchType?: string;
  sketchData?: unknown;
  backgroundImageUrl?: string | null;
  moisturePoints?: unknown;
  equipmentPoints?: unknown;
  /** RA-7091 — ClaimSketch.captureAdapter (manual | roomplan | …). */
  captureAdapter?: string;
  /**
   * RA-7656 — the user removed rooms on purpose (Clear Canvas or a room
   * delete). Replayed unchanged so the route applies a save without rooms.
   */
  userRemovedRooms?: boolean;
  /** Epoch ms at the moment the local sketch state was captured. */
  clientUpdatedAt: number;
  /**
   * RA-8056 — the floor revision the editor based this save on (the one it
   * loaded or last saved, or `none` for a floor it never saw saved). Sent
   * unchanged as `x-sketch-revision` on replay. Absent on entries queued
   * before revisions existed; those keep the timestamp check.
   */
  baseRevision?: string;
  /**
   * RA-8056 — the editor session (one mounted editor) that queued the save.
   * Coalescing collapses only this session's own saves for a floor.
   */
  editorSessionId?: string;
  /**
   * RA-8056 — the route refused this save as a revision conflict and the
   * editor queued it so the user keeps it (it lands in Sync failed). It is
   * never coalesced away or dropped as superseded: no later save holds it.
   */
  refusedAsConflict?: boolean;
}

/**
 * RA-8056 — fired on `window` after a queued sketch save replays
 * successfully, so the editor session that queued it adopts the floor's new
 * revision instead of refusing its own next save as a conflict.
 */
export const SKETCH_SAVE_REPLAYED_EVENT = "restoreassist:sketch-save-replayed";
/**
 * RA-8197 — the same announcement on a BroadcastChannel, so an editor in
 * another tab hears it when this tab held the drain lock and replayed that
 * editor's queued save.
 */
export const SKETCH_SAVE_REPLAYED_CHANNEL = "restoreassist:sketch-save-replayed";
export interface SketchSaveReplayedDetail {
  inspectionId: string;
  floorNumber: number;
  editorSessionId: string | null;
  baseRevision: string | null;
  revision: string | null;
  /** RA-7968 - which copy of the floor was saved (the payload's own time). */
  clientUpdatedAt: number | null;
}

export interface SyncQueueEntry {
  /** Absent on legacy rows, which remain quarantined intact. */
  owner?: OfflineOwner;
  id: string;
  type: QueueEntryType;
  endpoint: string;
  method: "POST" | "PUT" | "PATCH";
  payload: unknown;
  inspectionId: string;
  /** ISO timestamp when this entry was queued */
  queuedAt: string;
  /**
   * RA-9362 - when Save was pressed, by this device's clock, and how far that
   * clock was from the server's. Older entries have neither.
   */
  takenAt?: string;
  clockOffsetMs?: number;
  clockErrorMs?: number;
  /** RA-9362 - in the failed list until the user checks the time it was taken. */
  checkTime?: boolean;
  /** RA-9362 - the user was shown the time taken and chose to send it. */
  timeConfirmed?: boolean;
  /** ISO timestamp of last sync attempt */
  lastAttemptAt?: string;
  /**
   * RA-7968 - the earliest send of this reading whose outcome is unknown, by the
   * screen or by a drain. Present means it may already be on the server, whose
   * Idempotency-Key lives from then. Only a definite refusal of that same send
   * clears it; Retry never does. Older entries have none and fall back to
   * `queuedAt` once tried.
   */
  firstSentAt?: string;
  /** RA-9362 - how far the clock was from the server's at that send, when a drain made it. */
  firstSentOffsetMs?: number;
  /**
   * RA-7968 - when the user, warned that this reading may already be on the job,
   * chose to send it anyway. It allows that send and its repeats for as long as
   * the server knows the key, and ends when the job refuses it as finished.
   */
  sendAnywayFrom?: string;
  /** RA-9362 - how far the clock was from the server's when that send was made. */
  sendAnywayOffsetMs?: number;
  /**
   * RA-7968 - the server could not say whether this reading arrived and its key
   * has expired. It waits in the failed list; only an explicit Retry sends it.
   */
  mayBeOnJob?: boolean;
  /**
   * RA-7968 - refused because the job is finished, by status AND code. Another
   * 423 (customer preview) sets `rejectedStatus` only.
   */
  finishedJobRefusal?: boolean;
  retryCount: number;
  status: "pending" | "processing" | "failed";
  /**
   * RA-8242 - the HTTP status of a permanent rejection. Set only when the
   * server refused the save for good; the entry is then `failed` and the
   * payload is kept untouched for the technician to fix, export or discard.
   * Do not read "finished job" from it; use `finishedJobRefusal`.
   */
  rejectedStatus?: number;
}

/**
 * RA-8242 - a 4xx the server will give again for the same payload. 408
 * (timeout), 409 (handled on its own below) and 429 (rate limit) can succeed
 * later, so they are not permanent. 401 and 403 never reach this check:
 * `fetchOfflineReplay` pauses the queue on them.
 */
function isPermanentRejection(status: number): boolean {
  return (
    status >= 400 &&
    status < 500 &&
    status !== 408 &&
    status !== 409 &&
    status !== 429
  );
}

export interface SyncConflict {
  owner?: OfflineOwner;
  id: string;
  entryId: string;
  localPayload: unknown;
  serverPayload: unknown;
  conflictedAt: string;
  resolved: boolean;
}

export interface QueueStats {
  pending: number;
  failed: number;
  conflicts: number;
  status: SyncStatus;
}

// ─── DATABASE INITIALISATION ──────────────────────────────────────────────────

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

      // Sync queue store
      if (!db.objectStoreNames.contains(QUEUE_STORE)) {
        const store = db.createObjectStore(QUEUE_STORE, { keyPath: "id" });
        store.createIndex("by-status", "status", { unique: false });
        store.createIndex("by-inspection", "inspectionId", { unique: false });
        store.createIndex("by-type", "type", { unique: false });
      }

      // Conflict store
      if (!db.objectStoreNames.contains(CONFLICT_STORE)) {
        const conflictStore = db.createObjectStore(CONFLICT_STORE, {
          keyPath: "id",
        });
        conflictStore.createIndex("by-resolved", "resolved", { unique: false });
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
  return `nir-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
}

// ─── QUEUE OPERATIONS ─────────────────────────────────────────────────────────

/**
 * Add an API write to the offline queue.
 * Call this when a fetch fails due to offline status, or proactively
 * when the app detects it is offline before making the request.
 */
export async function queueWrite(
  {
    capturedBy,
    taken,
    ...entry
  }: Omit<
    SyncQueueEntry,
    "id" | "queuedAt" | "retryCount" | "status" | "takenAt" | "clockOffsetMs" | "clockErrorMs"
  > & {
    id?: string;
    /** RA-9362 - from captureMoment(), called as Save was pressed. */
    taken?: CaptureMoment;
    /** RA-7968 - from beginCapture(); files the work under who captured it. */
    capturedBy?: CaptureOwner;
  },
): Promise<string> {
  const moment = isInsertedReading(entry.type) ? (taken ?? captureMoment()) : undefined;
  const owner = capturedBy ? ownerForCapture(capturedBy) : requireOfflineOwner();
  const db = await openDatabase();
  if (!capturedBy && !ownsOfflineEntry({ owner })) throw new Error("Offline account changed; work was not overwritten");
  const id = entry.id ?? generateId();

  const queueEntry: SyncQueueEntry = {
    ...entry,
    ...moment,
    owner,
    id,
    queuedAt: new Date().toISOString(),
    retryCount: 0,
    status: "pending",
  };

  return new Promise((resolve, reject) => {
    const tx = db.transaction(QUEUE_STORE, "readwrite");
    const store = tx.objectStore(QUEUE_STORE);
    const req = store.add(queueEntry);
    req.onsuccess = () => {
      // Attempt Background Sync if supported (Chromium)
      if ("serviceWorker" in navigator && "SyncManager" in window) {
        navigator.serviceWorker.ready
          .then((sw) =>
            ((sw as any).sync as any).register("nir-inspection-sync"),
          )
          .catch(() => {
            /* SW not yet active, online listener will handle it */
          });
      }
    };
    req.onerror = () => reject(req.error);
    tx.oncomplete = () => { notifySyncQueueChanged(); resolve(id); };
    tx.onabort = () => reject(tx.error ?? new Error("Queued work was not saved"));
  });
}

/**
 * Gap 2 (17/12/2026) — save a moisture reading from the OFFLINE page, for a
 * job opened from its offline pack (lib/offline/job-pack.ts).
 *
 * On /offline there is no verified owner in memory (a cold start with no
 * signal), so `queueWrite` refuses. This takes the owner the offline page is
 * allowed to act for (`resolveOfflineActor`, the same rule claim capture uses)
 * and refuses unless it is still the owner the job view was opened for. The
 * entry is replayed only by `drainQueue`, which sends nothing until that same
 * owner has been verified online again (`ownsOfflineEntry`), exactly as for
 * claims captured offline. Only moisture readings: their endpoint is fixed
 * here, and the queue id is the Idempotency-Key on replay.
 */
export async function queueOfflineReading(input: {
  inspectionId: string;
  payload: Record<string, unknown>;
  openedFor: OfflineOwner;
  id?: string;
}): Promise<string> {
  // RA-9362 - before anything is awaited: the time the reading was taken.
  const moment = captureMoment();
  const owner = await resolveOfflineActor();
  if (!owner || !sameOfflineOwner(owner, input.openedFor)) {
    throw new Error("This device is no longer signed in as the account that opened this job. Nothing was saved.");
  }
  const db = await openDatabase();
  if (!sameOfflineOwner(await resolveOfflineActor(), owner)) {
    throw new Error("The account changed while saving. Nothing was saved.");
  }
  const id = input.id ?? generateId();
  const entry: SyncQueueEntry = {
    ...moment,
    owner: { ...owner },
    id,
    type: "moisture-reading",
    endpoint: `/api/inspections/${encodeURIComponent(input.inspectionId)}/moisture`,
    method: "POST",
    payload: input.payload,
    inspectionId: input.inspectionId,
    queuedAt: new Date().toISOString(),
    retryCount: 0,
    status: "pending",
  };
  return new Promise((resolve, reject) => {
    const tx = db.transaction(QUEUE_STORE, "readwrite");
    const req = tx.objectStore(QUEUE_STORE).add(entry);
    req.onerror = () => reject(req.error);
    tx.oncomplete = () => { notifySyncQueueChanged(); resolve(id); };
    tx.onabort = () => reject(tx.error ?? new Error("The reading was not saved"));
  });
}

/** Gap 2 — how many saves for this job are waiting on this device, for the given owner only. */
export function countQueuedForOwner(owner: OfflineOwner | null, inspectionId: string): Promise<number> {
  return countForOwner(owner, inspectionId, (entry) => entry.status !== "failed");
}

/** How many saves for this job won't be sent until somebody looks at them. They are still on this device. */
export function countStoppedForOwner(owner: OfflineOwner | null, inspectionId: string): Promise<number> {
  return countForOwner(owner, inspectionId, (entry) => entry.status === "failed");
}

async function countForOwner(
  owner: OfflineOwner | null,
  inspectionId: string,
  counts: (entry: SyncQueueEntry) => boolean,
): Promise<number> {
  if (!owner) return 0;
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const req = db.transaction(QUEUE_STORE, "readonly").objectStore(QUEUE_STORE).index("by-inspection").getAll(inspectionId);
    req.onsuccess = () =>
      resolve((req.result as SyncQueueEntry[]).filter((e) => counts(e) && sameOfflineOwner(e.owner, owner)).length);
    req.onerror = () => reject(req.error);
  });
}

/**
 * RA-1762 — sketch-specific enqueue with coalesce-by-(inspectionId, floorNumber).
 *
 * Reasoning: SketchEditorV2 autosaves on a 1.5 s debounce. With active
 * drawing while offline, that produces an entry every ~1.5 s carrying a
 * full Fabric `toJSON()` payload (often hundreds of KB). Without
 * coalescing, 10 minutes offline → ~400 entries × ~200 KB each ≈ 80 MB
 * in IDB, and Chrome will throw QuotaExceededError on `store.add()`.
 * Coalescing also matches the user's intent — they care about the
 * latest state of each floor, not the history.
 *
 * Coalesce strategy: in a single readwrite transaction, scan all
 * pending entries for this inspection via the `by-inspection` index,
 * delete any `sketch-save` entries with the same `floorNumber`, then
 * add the new entry. Atomic — no race window where the floor is
 * unrepresented.
 *
 * `endpoint` and `method` are fixed to the sketches POST route so the
 * caller can't accidentally point a sketch save at a different
 * endpoint (would silently corrupt cross-type drains).
 */
/**
 * RA-7968 - `jobFinished` stores a save the server refused because the job is
 * finished. It goes straight to the failed list, so nothing sends it until the
 * user retries, and replaces this session's earlier copy of the floor.
 */
export async function enqueueSketchSave(
  inspectionId: string,
  payload: SketchSavePayload,
  {
    jobFinished = false,
    capturedBy,
  }: { jobFinished?: boolean; capturedBy?: CaptureOwner } = {},
): Promise<string> {
  const owner = capturedBy ? ownerForCapture(capturedBy) : requireOfflineOwner();
  const accountChanged = () => !capturedBy && !ownsOfflineEntry({ owner });
  const db = await openDatabase();
  if (accountChanged()) throw new Error("Offline account changed; work was not overwritten");
  const id = generateId();

  const queueEntry: SyncQueueEntry = {
    owner,
    id,
    type: "sketch-save",
    endpoint: `/api/inspections/${inspectionId}/sketches`,
    method: "POST",
    payload,
    inspectionId,
    queuedAt: new Date().toISOString(),
    retryCount: 0,
    status: "pending",
    ...(jobFinished
      ? {
          status: "failed" as const,
          rejectedStatus: FINISHED_JOB_STATUS,
          finishedJobRefusal: true,
          lastAttemptAt: new Date().toISOString(),
        }
      : {}),
  };

  return new Promise((resolve, reject) => {
    const tx = db.transaction(QUEUE_STORE, "readwrite");
    const store = tx.objectStore(QUEUE_STORE);
    const index = store.index("by-inspection");
    const cursorReq = index.openCursor(IDBKeyRange.only(inspectionId));

    cursorReq.onsuccess = (evt) => {
      if (accountChanged()) {
        tx.abort();
        return;
      }
      const cursor = (evt.target as IDBRequest<IDBCursorWithValue>).result;
      if (cursor) {
        const existing = cursor.value as SyncQueueEntry;
        if (
          sameOfflineOwner(existing.owner ?? null, owner) &&
          existing.type === "sketch-save" &&
          (existing.status === "pending" ||
            (jobFinished &&
              isParkedByFinishedJob(existing) &&
              (existing.payload as SketchSavePayload).editorSessionId ===
                payload.editorSessionId)) &&
          (existing.payload as SketchSavePayload | null)?.floorNumber ===
            payload.floorNumber &&
          // RA-8056: another tab's queued edit for this floor is its own
          // work; keep it and let the route's revision check decide. An edit
          // the route refused as a conflict is kept whatever comes after it.
          (existing.payload as SketchSavePayload | null)?.refusedAsConflict !==
            true &&
          (payload.editorSessionId == null ||
            (existing.payload as SketchSavePayload | null)?.editorSessionId ==
              null ||
            (existing.payload as SketchSavePayload).editorSessionId ===
              payload.editorSessionId)
        ) {
          cursor.delete();
        }
        cursor.continue();
      } else {
        // Coalesce scan complete — add the new entry within the same tx.
        const addReq = store.add(queueEntry);
        addReq.onsuccess = () => {
          if (accountChanged()) {
            tx.abort();
            return;
          }
          // Best-effort Background Sync registration (Chromium).
          if (
            !jobFinished &&
            "serviceWorker" in navigator &&
            "SyncManager" in window
          ) {
            navigator.serviceWorker.ready
              .then((sw) =>
                ((sw as any).sync as any).register("nir-inspection-sync"),
              )
              .catch(() => {
                /* SW not yet active, online listener will handle it */
              });
          }
          // Resolve only after commit; abort must roll back earlier deletes.
        };
        addReq.onerror = () => reject(addReq.error);
      }
    };

    cursorReq.onerror = () => reject(cursorReq.error);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error("Offline account changed; work was not overwritten"));
    tx.oncomplete = () => { notifySyncQueueChanged(); resolve(id); };
  });
}

/**
 * Get all pending entries for an inspection.
 * Used to show the technician which data is not yet synced.
 */
export async function getPendingEntries(
  inspectionId?: string,
): Promise<SyncQueueEntry[]> {
  const db = await openDatabase();

  return new Promise((resolve, reject) => {
    const tx = db.transaction(QUEUE_STORE, "readonly");
    const store = tx.objectStore(QUEUE_STORE);

    let req: IDBRequest<SyncQueueEntry[]>;

    if (inspectionId) {
      const index = store.index("by-inspection");
      req = index.getAll(inspectionId);
    } else {
      const index = store.index("by-status");
      req = index.getAll("pending");
    }

    req.onsuccess = () => resolve(req.result.filter(ownsOfflineEntry));
    req.onerror = () => reject(req.error);
  });
}

/**
 * RA-1769 — get all `failed` entries (optionally scoped to one inspection).
 *
 * Failed entries are produced by `markEntryFailed` after `MAX_RETRY_COUNT`
 * (or `SKETCH_SAVE_MAX_RETRY_COUNT`) attempts. They will not be drained
 * automatically — the user must explicitly retry, export, or discard via
 * the recovery UI.
 */
export async function getFailedEntries(
  inspectionId?: string,
): Promise<SyncQueueEntry[]> {
  const db = await openDatabase();

  return new Promise((resolve, reject) => {
    const tx = db.transaction(QUEUE_STORE, "readonly");
    const store = tx.objectStore(QUEUE_STORE);
    const statusIndex = store.index("by-status");
    const req = statusIndex.getAll("failed");

    req.onsuccess = () => {
      const all = req.result.filter(ownsOfflineEntry);
      resolve(
        inspectionId ? all.filter((e) => e.inspectionId === inspectionId) : all,
      );
    };
    req.onerror = () => reject(req.error);
  });
}

/**
 * RA-1769 — reset a failed entry to `pending` so the next drain picks it
 * up. Wipes the retry history so the new drain starts with a fresh retry
 * budget. Returns true if the entry was found and reset, false if it had
 * already been removed (e.g. cross-tab race).
 *
 * RA-7968 - the check and the reset share one transaction, so an entry another
 * tab removed or another account owns is never written back.
 *
 * RA-9362 - `asked` is what this screen was asking when the person pressed it. If
 * the time, or the chance that it is already on the job, has to be asked about
 * and this screen did not ask (another tab moved it on, or the day ran out while
 * it was open), the entry stays where it is.
 */
export async function retryFailedEntry(id: string, asked?: RetryQuestions): Promise<boolean> {
  const db = await openDatabase();

  const reset = await changeQueueRow<SyncQueueEntry>(db, QUEUE_STORE, id, (entry) => {
    if (!ownsOfflineEntry(entry) || entry.status !== "failed") return undefined;
    if (entry.checkTime && !asked?.time) return undefined;
    if (asked && mayAlreadyBeOnJob(entry) && !asked.mayBeOnJob) return undefined;
    return {
      ...entry,
      status: "pending",
      retryCount: 0,
      lastAttemptAt: undefined,
      rejectedStatus: undefined,
      finishedJobRefusal: undefined,
      // The record of an earlier send stays whatever the user chose: choosing to
      // send does not say whether that one arrived.
      firstSentAt: earliestUncertainSend(entry),
      ...(entry.checkTime ? { checkTime: undefined, timeConfirmed: true } : {}),
      ...(mayAlreadyBeOnJob(entry)
        ? {
            mayBeOnJob: undefined,
            // The send itself notes both again, once the clock has been checked.
            sendAnywayFrom: new Date().toISOString(),
            sendAnywayOffsetMs: undefined,
          }
        : {}),
    };
  });
  if (!reset) return false;
  notifySyncQueueChanged();

  // Kick the drain so the user sees their retry happen immediately
  // instead of waiting for the next 5 s polling tick.
  void drainQueue(true);
  return true;
}

/**
 * RA-1769 — permanently remove a failed entry. Use when the user has
 * exported the payload to file or explicitly chosen to discard. No
 * confirmation gate at this layer; the caller (UI) is responsible for
 * asking the user before invoking.
 */
/**
 * RA-8056 — a live save from an editor session carries that session's newest
 * canvas for the floor, so its own older queued saves for the floor are
 * superseded. Drop them: replayed with the older revision they would be
 * refused and sit in Sync failed with nothing left to retry. Other sessions'
 * entries, other floors and failed entries are left alone, except this
 * session's copy kept while the job was finished (RA-7968): this save holds it.
 * `savedUpdatedAt` is that save's own time: a copy made after it is newer work
 * and stays.
 */
export async function discardSupersededSketchSaves(
  inspectionId: string,
  floorNumber: number,
  editorSessionId: string,
  savedUpdatedAt: number,
): Promise<void> {
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(QUEUE_STORE, "readwrite");
    const index = tx.objectStore(QUEUE_STORE).index("by-inspection");
    const cursorReq = index.openCursor(IDBKeyRange.only(inspectionId));
    let removed = 0;
    cursorReq.onsuccess = (evt) => {
      const cursor = (evt.target as IDBRequest<IDBCursorWithValue>).result;
      if (!cursor) return;
      const entry = cursor.value as SyncQueueEntry;
      const payload = entry.payload as SketchSavePayload | null;
      if (
        ownsOfflineEntry(entry) &&
        entry.type === "sketch-save" &&
        (entry.status === "pending" || isParkedByFinishedJob(entry)) &&
        payload?.floorNumber === floorNumber &&
        payload?.editorSessionId === editorSessionId &&
        payload?.refusedAsConflict !== true &&
        !(payload.clientUpdatedAt > savedUpdatedAt)
      ) {
        cursor.delete();
        removed++;
      }
      cursor.continue();
    };
    cursorReq.onerror = () => reject(cursorReq.error);
    tx.onerror = () => reject(tx.error);
    tx.oncomplete = () => {
      if (removed > 0) notifySyncQueueChanged();
      resolve();
    };
  });
}

/**
 * RA-7968 - removes the entry only while it is still failed. One that Retry has
 * just taken back is on its way to the server and is left alone.
 */
export async function removeFailedEntry(id: string): Promise<void> {
  const db = await openDatabase();
  const removed = await changeQueueRow<SyncQueueEntry>(db, QUEUE_STORE, id, (entry) =>
    ownsOfflineEntry(entry) && entry.status === "failed" ? "delete" : undefined,
  );
  if (removed) notifySyncQueueChanged();
}

/**
 * Drain the sync queue — call all pending entries against the server.
 * Called automatically on the 'online' event and by the service worker
 * Background Sync handler.
 *
 * @returns number of entries successfully synced
 */
/**
 * RA-1768 — cross-tab single-flight via navigator.locks.
 *
 * Without the lock: two tabs of the same inspection both fire `online`,
 * both call drainQueue(), both read the same pending entries from IDB,
 * both POST to the server, both attempt removeEntry. Today this works
 * by accident — every queued endpoint happens to be idempotent — but
 * that's an implicit contract no caller is aware of and will silently
 * break the moment a non-idempotent endpoint is added to the queue.
 *
 * With the lock: at most one tab drains at a time (exclusive mode).
 * Subsequent tabs queue behind the holder and drain after, by which
 * point the first tab has typically cleared the queue (the second
 * tab's drain returns 0). Lock name is namespaced so it doesn't
 * collide with any unrelated `navigator.locks` users.
 *
 * Fallback: when `navigator.locks` is unavailable (older browsers),
 * drainQueue calls drainQueueImpl directly, preserving today's
 * implicit-idempotency behaviour.
 */
const SYNC_DRAIN_LOCK_NAME = "nir-sync-drain";

export async function drainQueue(ownRun = false): Promise<number> {
  if (typeof window === "undefined" || !navigator.onLine) return 0;

  if (!getOfflineOwner()) return 0;
  return withOfflineDrainLock(SYNC_DRAIN_LOCK_NAME, drainQueueImpl, ownRun);
}

type ExportMoistureRow = {
  /** When it was taken, which can be long before it was sent. */
  readingDate?: string;
  arrivedAt?: string;
  location?: string;
  material?: string;
  moistureContent?: number;
};

/** Allowance for a device clock that runs ahead of the server's. */
const LISTED_READING_CLOCK_SLACK_MS = 10 * 60 * 1000;

/** `take` on the moisture readings in GET export-data, newest first. */
const EXPORT_READINGS_CAP = 30;

/** RA-7968 - see `firstSentAt`. An older entry already tried has no time of its own. */
function earliestUncertainSend(entry: SyncQueueEntry): string | undefined {
  return entry.firstSentAt ?? (entry.retryCount > 0 ? entry.queuedAt : undefined);
}

/** Compared as the moisture route stores the text (its own cleaner and limits). */
function sameReading(entry: SyncQueueEntry, row: ExportMoistureRow): boolean {
  const p = (entry.payload ?? {}) as {
    location?: unknown;
    surfaceType?: unknown;
    moistureLevel?: unknown;
  };
  return (
    typeof p.moistureLevel === "number" &&
    p.moistureLevel === row.moistureContent &&
    sanitizeString(p.location, 200) === row.location &&
    sanitizeString(p.surfaceType, 100) === row.material
  );
}

/**
 * RA-7968 - could one of these rows be this reading? The server stores no entry
 * id with a reading, so a row with the same content may equally be a second,
 * identical one. A match therefore never proves this reading arrived. Rows saved
 * well before the first send are not it, and a full page that does not reach
 * back to the first send proves nothing.
 */
function findReading(
  entry: SyncQueueEntry,
  rows: ExportMoistureRow[],
): "ambiguous" | "missing" {
  // By the server's clock, like the rows, as far as this device could tell. The
  // clock was only checked at the send when `firstSentOffsetMs` says so: it may
  // have been corrected since the reading was taken, so then the earlier of the
  // two times counts.
  const stamped = Date.parse(earliestUncertainSend(entry) ?? entry.queuedAt);
  const sentAt = stamped + (entry.firstSentOffsetMs ?? Math.min(0, entry.clockOffsetMs ?? 0));
  // Every comparison allows for the device clock running ahead of the server's.
  const earliest = sentAt - LISTED_READING_CLOCK_SLACK_MS;
  const savedAt = (row: ExportMoistureRow) => Date.parse(row.arrivedAt ?? row.readingDate ?? "");
  // A matching row with no usable date may be this one, so it is not ruled out.
  if (rows.some((row) => sameReading(entry, row) && !(savedAt(row) < earliest))) {
    return "ambiguous";
  }
  const reachesFirstSend =
    rows.length < EXPORT_READINGS_CAP || rows.some((row) => savedAt(row) < earliest);
  return reachesFirstSend ? "missing" : "ambiguous";
}

/**
 * RA-7862 B15 — moisture rows are time-series; after idempotency TTL expires a
 * blind re-POST duplicates, so look on the job first. RA-7968: this only looks.
 * Nothing but the server naming the saved reading removes it from the device.
 */
async function lookForReading(
  entry: SyncQueueEntry,
): Promise<"ambiguous" | "missing" | "unread" | "offline"> {
  const readback = await fetchOfflineReplay(
    entry.owner,
    `/api/inspections/${entry.inspectionId}/export-data`,
    { cache: "no-store" },
  );
  if (!readback) return "offline";
  const data = readback.ok ? await readback.json().catch(() => null) : null;
  const readings = data?.moistureReadings;
  if (!Array.isArray(readings)) return "unread";
  return findReading(entry, readings as ExportMoistureRow[]);
}

/**
 * Server-side Idempotency-Key lifetime, `TTL_MS` in lib/idempotency.ts (a
 * server module, so not imported here; a test pins the two together). While
 * a key lives, a replayed POST cannot insert twice.
 */
export const MOISTURE_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
// Read back an hour early so a slow clock or a long drain cannot straddle expiry.
const MOISTURE_VERIFY_AFTER_MS = MOISTURE_IDEMPOTENCY_TTL_MS - 60 * 60 * 1000;

/**
 * RA-7968 - an earlier send may have arrived and the server may have forgotten
 * its key, so sending again could save the reading twice. Once the user has
 * chosen to send anyway, only the sends since then count.
 */
function earlierSendOutlivedItsKey(entry: SyncQueueEntry): boolean {
  const sentAt = entry.sendAnywayFrom ?? earliestUncertainSend(entry);
  if (sentAt === undefined) return false;
  const at = Date.parse(sentAt);
  if (!Number.isFinite(at)) return true;
  const age = Date.now() - at;
  // RA-9362: the key ages by the server's clock. If this one was changed since
  // the send, its own count is wrong by the change.
  const then = entry.sendAnywayFrom
    ? entry.sendAnywayOffsetMs
    : (entry.firstSentOffsetMs ?? entry.clockOffsetMs);
  const now = clockOffsetNow();
  const changedBy = then === undefined || now === undefined ? 0 : now - then;
  return Math.max(age, age + changedBy) >= MOISTURE_VERIFY_AFTER_MS;
}

/** RA-9362 - the account check showed that an earlier send's key has expired. */
class EarlierSendUnknownError extends Error {}

/**
 * RA-7968 - only a person can say whether this reading arrived. The panel warns
 * on it and Retry then sends, so both must ask here. Room conditions have no
 * look-up, so they need a person as soon as the key has expired.
 */
export function mayAlreadyBeOnJob(entry: SyncQueueEntry): boolean {
  return (
    entry.mayBeOnJob === true ||
    // Waiting for its time to be checked, with an earlier send nobody heard back from.
    (entry.checkTime === true && earliestUncertainSend(entry) !== undefined) ||
    (entry.type === "environmental-data" && earlierSendOutlivedItsKey(entry))
  );
}

/** RA-9362 - what a screen asks about an entry. Work it out as the screen is drawn, not when it is pressed. */
export interface RetryQuestions {
  time: boolean;
  mayBeOnJob: boolean;
}

export function retryQuestions(entry: SyncQueueEntry): RetryQuestions {
  return { time: entry.checkTime === true, mayBeOnJob: mayAlreadyBeOnJob(entry) };
}

/** RA-9362 - an entry from before the time was recorded has only `queuedAt`. */
export function readingMoment(entry: SyncQueueEntry): CaptureMoment {
  return {
    takenAt: entry.takenAt ?? entry.queuedAt,
    clockOffsetMs: entry.clockOffsetMs,
    clockErrorMs: entry.clockErrorMs,
  };
}

/** Rows the server inserts, so a repeat past the key's life is a second row. */
function isInsertedReading(type: QueueEntryType): boolean {
  return type === "moisture-reading" || type === "environmental-data";
}

/**
 * RA-7968 - record the first send before the request leaves, so a lost answer
 * still leaves the time behind. `undo` runs when nothing was sent after all.
 */
function firstSendStamp(db: IDBDatabase, entry: SyncQueueEntry) {
  // RA-9362: the first send since the user chose to send it anyway.
  const resend =
    entry.sendAnywayFrom !== undefined &&
    entry.sendAnywayOffsetMs === undefined &&
    entry.retryCount === 0;
  if (!isInsertedReading(entry.type) || (entry.firstSentAt && !resend)) return null;
  const write = (stamp: Partial<SyncQueueEntry>) =>
    changeQueueRow<SyncQueueEntry>(db, QUEUE_STORE, entry.id, (current) => ({ ...current, ...stamp }));
  return {
    set: async () => {
      const now = new Date().toISOString();
      const offset = clockOffsetNow();
      const kept = await write({
        ...(entry.firstSentAt
          ? {}
          : {
              firstSentAt: earliestUncertainSend(entry) ?? now,
              // Only for a send made now: an older one was made by an unknown clock.
              firstSentOffsetMs: entry.retryCount === 0 ? offset : undefined,
            }),
        ...(resend ? { sendAnywayFrom: now, sendAnywayOffsetMs: offset } : {}),
      });
      if (!kept) throw new Error("This reading is no longer waiting to be sent");
    },
    undo: async () => {
      await write({
        ...(entry.firstSentAt ? {} : { firstSentAt: undefined, firstSentOffsetMs: undefined }),
        ...(resend ? { sendAnywayFrom: entry.sendAnywayFrom, sendAnywayOffsetMs: undefined } : {}),
      });
    },
  };
}

async function drainQueueImpl(): Promise<number> {
  if (typeof window === "undefined" || !navigator.onLine) return 0;

  let db: IDBDatabase;
  try {
    db = await openDatabase();
  } catch {
    return 0;
  }

  const entries = await new Promise<SyncQueueEntry[]>((resolve, reject) => {
    const tx = db.transaction(QUEUE_STORE, "readonly");
    const store = tx.objectStore(QUEUE_STORE);
    const index = store.index("by-status");
    const req = index.getAll("pending");
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

  let syncedCount = 0;

  for (const entry of entries) {
    if (!ownsOfflineEntry(entry)) continue;
    // RA-1762 — per-type retry budget. Sketches use a much higher cap
    // because losing 30+ minutes of canvas work to a transient outage
    // is unacceptable; other types keep the historical 5-attempt limit.
    if (entry.retryCount >= getMaxRetryCount(entry.type)) {
      await markEntryFailed(db, entry.id);
      continue;
    }
    // Before this send: a refusal below proves only that THIS send saved nothing.
    const sentEarlier = earliestUncertainSend(entry) !== undefined;
    let notOnJob = false;

    try {
      // Room conditions have no look-up, so past the key's life only the user
      // can say whether the first send arrived.
      if (mayAlreadyBeOnJob(entry)) {
        await markEntryFailed(db, entry.id, { mayBeOnJob: true });
        continue;
      }
      // Inside the key's life a retry (409 in flight, 5xx, lost response, a 2xx
      // that named nothing) is safe to POST. Past it, look on the job first.
      if (entry.type === "moisture-reading" && earlierSendOutlivedItsKey(entry)) {
        const found = await lookForReading(entry);
        if (found === "offline") break;
        // A failed look-up is not an empty job. After the last try, and
        // whenever the job may hold this reading, the user decides.
        const lastTry = entry.retryCount + 1 >= getMaxRetryCount(entry.type);
        if (found === "ambiguous" || (found === "unread" && lastTry)) {
          await markEntryFailed(db, entry.id, { mayBeOnJob: true });
          continue;
        }
        if (found === "unread") {
          await incrementRetry(db, entry.id);
          continue;
        }
        // "missing": the server does not hold this reading, so POST it.
        notOnJob = true;
      }

      // RA-1762 — sketch-save entries piggyback the staleness check on
      // the `x-client-updated-at` header. Idempotency-Key is sent for every
      // type (RA-7568 moisture replay; evidence/mobile already did this).
      // Unrelated routes ignore the extra headers.
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        // Same contract as lib/evidence-upload-queue.ts and the mobile
        // sync engine: the queue entry id is the Idempotency-Key, so a
        // lost response + reconnect cannot double-insert (RA-1266 / RA-7568).
        "Idempotency-Key": entry.id,
        "X-RestoreAssist-Mutation-Id": entry.id,
      };
      if (entry.type === "sketch-save") {
        const sketchPayload = entry.payload as SketchSavePayload | null;
        if (sketchPayload?.clientUpdatedAt != null) {
          headers["x-client-updated-at"] = String(
            sketchPayload.clientUpdatedAt,
          );
        }
        // RA-8056: the revision the save was based on, replayed unchanged.
        if (typeof sketchPayload?.baseRevision === "string") {
          headers[FLOOR_REVISION_HEADER] = sketchPayload.baseRevision;
        }
      }

      const stamp = firstSendStamp(db, entry);
      const response = await fetchOfflineReplay(
        entry.owner,
        entry.endpoint,
        {
          method: entry.method,
          headers,
          body: JSON.stringify(entry.payload),
        },
        stamp?.set,
        stamp?.undo,
        isInsertedReading(entry.type)
          ? () => {
              const at = takenAtOnServer(readingMoment(entry), entry.timeConfirmed === true);
              // Asked again: the check above used the clock as it was measured before.
              if (!notOnJob && earlierSendOutlivedItsKey(entry)) throw new EarlierSendUnknownError();
              return { [TAKEN_AT_HEADER]: String(at) };
            }
          : undefined,
      );

      if (!response) break;
      // public/sw.js answers this when the signal drops: not one of this save's tries.
      if (response.headers?.get("x-nir-offline")) continue;
      if (response.ok) {
        if (isInsertedReading(entry.type)) {
          const posted = await response.json().catch(() => null);
          const saved =
            entry.type === "moisture-reading"
              ? posted?.moistureReading
              : posted?.environmentalData;
          // Only a 2xx naming the saved row is a receipt. Anything less is sent
          // again under the same key, which cannot save it twice.
          if (typeof saved?.id !== "string") {
            await incrementRetry(db, entry.id);
            continue;
          }
        }
        if (entry.type === "sketch-save") {
          await announceSketchReplay(entry, response);
        }
        await removeEntry(db, entry.id);
        syncedCount++;
      } else if (response.status === 409) {
        // RA-1762 — a 409 with `{ stale: true }` is the server telling
        // us this queued payload predates the latest server state for
        // this resource. Drop the entry silently; storing a conflict
        // record for "you tried to save older data" would be noise the
        // user can't act on. Other 409s (true conflicts) still go to
        // the conflict store for manual resolution.
        const serverPayload: { stale?: boolean } | null = await response
          .json()
          .catch(() => null);
        if (serverPayload?.stale === true) {
          await removeEntry(db, entry.id);
        } else if (
          entry.type === "sketch-save" &&
          isFloorRevisionConflict(serverPayload)
        ) {
          // RA-8056 — the floor changed elsewhere after this save's revision.
          // Keep the edit in the failed list the editor shows (retry, export,
          // discard); applying it would delete or detach the newer rooms.
          await markEntryFailed(db, entry.id);
        } else if (
          entry.type === "moisture-reading" ||
          entry.type === "environmental-data"
        ) {
          // RA-7568 / RA-7605 — moisture and environmental 409 are
          // withIdempotency in-flight / key reuse, not a sketch conflict.
          // Retry; do not drop the reading.
          await incrementRetry(db, entry.id);
        } else {
          await storeConflict(db, entry, serverPayload);
          await removeEntry(db, entry.id);
        }
      } else if (await isFinishedJobResponse(response)) {
        // RA-7968 - the job is finished. Sending again cannot help until it is
        // reopened, so keep the work in the failed list and carry on.
        await markEntryFailed(db, entry.id, {
          rejectedStatus: FINISHED_JOB_STATUS,
          finishedJobRefusal: true,
          sendAnywayFrom: undefined,
          ...(sentEarlier ? {} : { firstSentAt: undefined }),
        });
        if (entry.type === "sketch-save") announceFinishedJobSketch(entry);
      } else if (
        entry.type === "sketch-save" &&
        isPermanentRejection(response.status)
      ) {
        // RA-8242 - the server will never accept this payload (for example
        // two rooms sharing one id). Stop replaying it, keep the technician's
        // work in the failed list (retry, export, discard) and say so.
        await markEntryFailed(db, entry.id, {
          rejectedStatus: response.status,
        });
        announceSketchRejection(entry, response.status);
      } else if (
        isInsertedReading(entry.type) &&
        isPermanentRejection(response.status) &&
        response.status !== FINISHED_JOB_STATUS
      ) {
        // The same answer would come every time. Keep it, and what the answer was.
        // (A finished job is handled above; any other lock can lift.)
        await markEntryFailed(db, entry.id, {
          rejectedStatus: response.status,
          ...(sentEarlier ? {} : { firstSentAt: undefined }),
        });
      } else {
        // Retriable error
        await incrementRetry(db, entry.id);
      }
    } catch (error) {
      // RA-9362 - nothing was sent. Ask the user rather than guess the time.
      if (error instanceof ReadingTimeUncertainError) {
        await markEntryFailed(db, entry.id, { checkTime: true, timeConfirmed: undefined });
        continue;
      }
      if (error instanceof EarlierSendUnknownError) {
        await markEntryFailed(db, entry.id, { mayBeOnJob: true });
        continue;
      }
      // Not this reading's fault: it waits for the next drain, retries intact.
      if (error instanceof ServerTimeUnavailableError) continue;
      // A sign-out must not consume retries or discard work.
      if (ownsOfflineEntry(entry)) await incrementRetry(db, entry.id);
    }
  }

  return syncedCount;
}

/**
 * Get current sync status for display in the persistent status bar.
 * Maps to OFFLINE_REQUIREMENTS.syncStatusIndicator.states
 */
export async function getSyncStatus(): Promise<SyncStatus> {
  if (typeof window === "undefined") return "OFFLINE";

  if (!navigator.onLine) return "OFFLINE";

  let db: IDBDatabase;
  try {
    db = await openDatabase();
  } catch {
    return "OFFLINE";
  }

  const [pendingCount, conflictCount] = await Promise.all([
    countByStatus(db, "pending"),
    countConflicts(db),
  ]);

  if (conflictCount > 0) return "SYNC_CONFLICT";
  if (pendingCount > 0) return "PENDING_SYNC";
  return "SYNCED";
}

/**
 * Get queue statistics for the sync status UI element.
 */
export async function getQueueStats(): Promise<QueueStats> {
  const status = await getSyncStatus();

  if (typeof window === "undefined") {
    return { pending: 0, failed: 0, conflicts: 0, status: "OFFLINE" };
  }

  let db: IDBDatabase;
  try {
    db = await openDatabase();
  } catch {
    return { pending: 0, failed: 0, conflicts: 0, status: "OFFLINE" };
  }

  const [pending, failed, conflicts] = await Promise.all([
    countByStatus(db, "pending"),
    countByStatus(db, "failed"),
    countConflicts(db),
  ]);

  return { pending, failed, conflicts, status };
}

/**
 * Resolve a sync conflict using local (technician) version.
 * The server is overwritten with the local payload.
 */
export async function resolveConflictWithLocal(
  conflictId: string,
): Promise<void> {
  const db = await openDatabase();

  const conflict = await new Promise<SyncConflict | undefined>(
    (resolve, reject) => {
      const tx = db.transaction(CONFLICT_STORE, "readonly");
      const req = tx.objectStore(CONFLICT_STORE).get(conflictId);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    },
  );

  if (!conflict || !ownsOfflineEntry(conflict)) throw new Error("Conflict is unavailable for this account");

  // Re-queue with local payload
  const entry = conflict.localPayload as SyncQueueEntry;
  await queueWrite({
    type: entry.type,
    endpoint: entry.endpoint,
    method: "PUT", // Force overwrite
    payload: entry.payload,
    inspectionId: entry.inspectionId,
    taken: readingMoment(entry),
    timeConfirmed: entry.timeConfirmed,
  });

  // Mark conflict resolved
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(CONFLICT_STORE, "readwrite");
    const store = tx.objectStore(CONFLICT_STORE);
    const updated = { ...conflict, resolved: true };
    const req = store.put(updated);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

// ─── INTERNAL HELPERS ─────────────────────────────────────────────────────────

async function removeEntry(db: IDBDatabase, id: string): Promise<void> {
  await changeQueueRow<SyncQueueEntry>(db, QUEUE_STORE, id, () => "delete");
  notifySyncQueueChanged();
}

/**
 * RA-8056 — tell the editor session that queued a sketch save which revision
 * the floor is at now. Best-effort: a missing or unreadable body announces no
 * revision, and the editor then keeps the one it had.
 */
async function announceSketchReplay(
  entry: SyncQueueEntry,
  response: Response,
): Promise<void> {
  const payload = entry.payload as SketchSavePayload | null;
  if (!payload || typeof window === "undefined") return;
  const saved: unknown = await response
    .clone()
    .json()
    .catch(() => null);
  const detail: SketchSaveReplayedDetail = {
    inspectionId: entry.inspectionId,
    floorNumber: payload.floorNumber,
    editorSessionId: payload.editorSessionId ?? null,
    baseRevision: payload.baseRevision ?? null,
    revision: readFloorRevision(saved),
    clientUpdatedAt: payload.clientUpdatedAt ?? null,
  };
  window.dispatchEvent(
    new CustomEvent(SKETCH_SAVE_REPLAYED_EVENT, { detail }),
  );
  if (typeof BroadcastChannel !== "undefined") {
    try {
      const channel = new BroadcastChannel(SKETCH_SAVE_REPLAYED_CHANNEL);
      channel.postMessage(detail);
      channel.close();
    } catch {
      // Best-effort, like the window event: an editor that misses it keeps
      // the revision it had and its next save is answered as a conflict.
    }
  }
}

function sketchFloorName(entry: SyncQueueEntry): string {
  const payload = entry.payload as Partial<SketchSavePayload> | null;
  return payload?.floorLabel ?? `Floor ${payload?.floorNumber ?? "?"}`;
}

/** RA-7968 - kept back because its job is finished; never true for another 423. */
export function isParkedByFinishedJob(
  entry: Pick<SyncQueueEntry, "status" | "finishedJobRefusal">,
): boolean {
  return entry.status === "failed" && entry.finishedJobRefusal === true;
}

function announceFinishedJobSketch(entry: SyncQueueEntry): void {
  toast.error(
    `${sketchFloorName(entry)} is not saved: this job is finished. ` +
      "Your work is kept on this device under Sync failed.",
    { id: `sketch-rejected-${entry.id}`, duration: 15000 },
  );
}

function announceSketchRejection(entry: SyncQueueEntry, status: number): void {
  toast.error(
    `${sketchFloorName(entry)} is not saved. The server rejected it (error ${status}) and will not accept it as it is. ` +
      "Your work is kept on this device under Sync failed. Fix the problem, then press Retry, or export it.",
    { id: `sketch-rejected-${entry.id}`, duration: 15000 },
  );
}

async function markEntryFailed(
  db: IDBDatabase,
  id: string,
  outcome: Partial<
    Pick<
      SyncQueueEntry,
      | "rejectedStatus"
      | "finishedJobRefusal"
      | "mayBeOnJob"
      | "firstSentAt"
      | "sendAnywayFrom"
      | "checkTime"
      | "timeConfirmed"
    >
  > = {},
): Promise<void> {
  // RA-8056: an entry removed while its replay was in flight (a live save
  // superseded it) stays removed. There is nothing left to keep.
  await changeQueueRow<SyncQueueEntry>(db, QUEUE_STORE, id, (current) => ({
    ...current,
    status: "failed",
    ...outcome,
  }));
  notifySyncQueueChanged();
}

async function incrementRetry(db: IDBDatabase, id: string): Promise<void> {
  await changeQueueRow<SyncQueueEntry>(db, QUEUE_STORE, id, (current) => ({
    ...current,
    retryCount: current.retryCount + 1,
    lastAttemptAt: new Date().toISOString(),
  }));
}

async function storeConflict(
  db: IDBDatabase,
  entry: SyncQueueEntry,
  serverPayload: unknown,
): Promise<void> {
  const conflict: SyncConflict = {
    owner: entry.owner,
    id: generateId(),
    entryId: entry.id,
    localPayload: entry,
    serverPayload,
    conflictedAt: new Date().toISOString(),
    resolved: false,
  };

  return new Promise((resolve, reject) => {
    const tx = db.transaction(CONFLICT_STORE, "readwrite");
    const req = tx.objectStore(CONFLICT_STORE).add(conflict);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
}

async function countByStatus(db: IDBDatabase, status: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(QUEUE_STORE, "readonly");
    const index = tx.objectStore(QUEUE_STORE).index("by-status");
    const req = index.getAll(status);
    req.onsuccess = () => resolve((req.result as SyncQueueEntry[]).filter(ownsOfflineEntry).length);
    req.onerror = () => reject(req.error);
  });
}

async function countConflicts(db: IDBDatabase): Promise<number> {
  // IDBIndex.count() requires a valid IDB key. Booleans are NOT valid IDB keys
  // and passing `false` throws DataError. Use getAll() and filter in JS instead.
  return new Promise((resolve, reject) => {
    const tx = db.transaction(CONFLICT_STORE, "readonly");
    const req = tx.objectStore(CONFLICT_STORE).getAll();
    req.onsuccess = () => {
      const unresolved = (req.result as SyncConflict[]).filter(
        (c) => !c.resolved && ownsOfflineEntry(c),
      ).length;
      resolve(unresolved);
    };
    req.onerror = () => reject(req.error);
  });
}

// ─── ONLINE EVENT LISTENER ────────────────────────────────────────────────────

/**
 * Initialise the online event listener for automatic queue drain.
 * Call once from the root layout / offline provider.
 * Provides the Safari/Firefox fallback for Background Sync.
 */
export function initSyncOnReconnect(): () => void {
  if (typeof window === "undefined") return () => {};

  const handler = () => {
    drainQueue().catch((err) =>
      console.warn("[NIR Sync] Queue drain on reconnect failed:", err),
    );
  };

  window.addEventListener("online", handler);

  // Also listen for messages from the service worker Background Sync
  const onMessage = (event: MessageEvent) => {
    if (event.data?.type === "NIR_SYNC_TRIGGER") handler();
  };
  if ("serviceWorker" in navigator) navigator.serviceWorker.addEventListener("message", onMessage);

  // Drain immediately if already online and queue has entries
  if (navigator.onLine) {
    handler();
  }

  return () => {
    window.removeEventListener("online", handler);
    if ("serviceWorker" in navigator) navigator.serviceWorker.removeEventListener("message", onMessage);
  };
}
