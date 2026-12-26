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

import { getOfflineOwner, requireOfflineOwner, ownsOfflineEntry, fetchOfflineReplay, withOfflineDrainLock, resolveOfflineActor, type OfflineOwner } from "@/lib/offline/account-boundary";

import { sameOfflineOwner } from "@/lib/offline/ownership";
import { notifySyncQueueChanged } from "@/lib/offline/sync-status-event";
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
// MAX_RETRY_COUNT * RETRY_BACKOFF_MS) is unacceptable. Use a much higher cap
// for sketches; per-type overrides live in `getMaxRetryCount` below.
const SKETCH_SAVE_MAX_RETRY_COUNT = 1000; // ~effectively unlimited
const RETRY_BACKOFF_MS = [1000, 2000, 5000, 10000, 30000]; // exponential backoff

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
  /** ISO timestamp of last sync attempt */
  lastAttemptAt?: string;
  retryCount: number;
  status: "pending" | "processing" | "failed";
  /** RA-7862 B15 — POST succeeded; verify on server before another POST. */
  verifyPending?: boolean;
  /** Moisture / environmental row id from a successful POST body. */
  serverResourceId?: string;
  /**
   * RA-8242 - the HTTP status of a permanent rejection. Set only when the
   * server refused the save for good; the entry is then `failed` and the
   * payload is kept untouched for the technician to fix, export or discard.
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
  entry: Omit<SyncQueueEntry, "id" | "queuedAt" | "retryCount" | "status"> & {
    id?: string;
  },
): Promise<string> {
  const owner = requireOfflineOwner();
  const db = await openDatabase();
  if (!ownsOfflineEntry({ owner })) throw new Error("Offline account changed; work was not overwritten");
  const id = entry.id ?? generateId();

  const queueEntry: SyncQueueEntry = {
    ...entry,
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
export async function countQueuedForOwner(owner: OfflineOwner | null, inspectionId: string): Promise<number> {
  if (!owner) return 0;
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const req = db.transaction(QUEUE_STORE, "readonly").objectStore(QUEUE_STORE).index("by-inspection").getAll(inspectionId);
    req.onsuccess = () =>
      resolve((req.result as SyncQueueEntry[]).filter((e) => e.status !== "failed" && sameOfflineOwner(e.owner, owner)).length);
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
export async function enqueueSketchSave(
  inspectionId: string,
  payload: SketchSavePayload,
): Promise<string> {
  const owner = requireOfflineOwner();
  const db = await openDatabase();
  if (!ownsOfflineEntry({ owner })) throw new Error("Offline account changed; work was not overwritten");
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
  };

  return new Promise((resolve, reject) => {
    const tx = db.transaction(QUEUE_STORE, "readwrite");
    const store = tx.objectStore(QUEUE_STORE);
    const index = store.index("by-inspection");
    const cursorReq = index.openCursor(IDBKeyRange.only(inspectionId));

    cursorReq.onsuccess = (evt) => {
      if (!ownsOfflineEntry({ owner })) {
        tx.abort();
        return;
      }
      const cursor = (evt.target as IDBRequest<IDBCursorWithValue>).result;
      if (cursor) {
        const existing = cursor.value as SyncQueueEntry;
        if (
          sameOfflineOwner(existing.owner ?? null, owner) &&
          existing.type === "sketch-save" &&
          existing.status === "pending" &&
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
          if (!ownsOfflineEntry({ owner })) {
            tx.abort();
            return;
          }
          // Best-effort Background Sync registration (Chromium).
          if ("serviceWorker" in navigator && "SyncManager" in window) {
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
 * up. Wipes `retryCount` and `lastAttemptAt` so the new drain starts
 * with a fresh retry budget. Returns true if the entry was found and
 * reset, false if it had already been removed (e.g. cross-tab race).
 */
export async function retryFailedEntry(id: string): Promise<boolean> {
  const db = await openDatabase();

  const entry = await new Promise<SyncQueueEntry | undefined>(
    (resolve, reject) => {
      const tx = db.transaction(QUEUE_STORE, "readonly");
      const req = tx.objectStore(QUEUE_STORE).get(id);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    },
  );

  if (!entry || !ownsOfflineEntry(entry) || entry.status !== "failed") return false;

  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(QUEUE_STORE, "readwrite");
    const req = tx.objectStore(QUEUE_STORE).put({
      ...entry,
      status: "pending",
      retryCount: 0,
      lastAttemptAt: undefined,
    });
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });

  // Kick the drain so the user sees their retry happen immediately
  // instead of waiting for the next 5 s polling tick.
  void drainQueue();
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
 * entries, other floors and failed entries are left alone.
 */
export async function discardSupersededSketchSaves(
  inspectionId: string,
  floorNumber: number,
  editorSessionId: string,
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
        entry.status === "pending" &&
        payload?.floorNumber === floorNumber &&
        payload?.editorSessionId === editorSessionId &&
        payload?.refusedAsConflict !== true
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

export async function removeFailedEntry(id: string): Promise<void> {
  const entry = (await getFailedEntries()).find((item) => item.id === id);
  if (!entry || !ownsOfflineEntry(entry)) return;
  const db = await openDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(QUEUE_STORE, "readwrite");
    const req = tx.objectStore(QUEUE_STORE).delete(id);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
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

export async function drainQueue(): Promise<number> {
  if (typeof window === "undefined" || !navigator.onLine) return 0;

  if (!getOfflineOwner()) return 0;
  return withOfflineDrainLock(SYNC_DRAIN_LOCK_NAME, drainQueueImpl);
}

type ExportMoistureRow = {
  location?: string;
  material?: string;
  moistureContent?: number;
};

function moisturePayloadMatchesExport(
  payload: unknown,
  row: ExportMoistureRow,
): boolean {
  if (!payload || typeof payload !== "object") return false;
  const p = payload as {
    location?: string;
    surfaceType?: string;
    moistureLevel?: number;
  };
  return (
    typeof p.location === "string" &&
    typeof p.surfaceType === "string" &&
    typeof p.moistureLevel === "number" &&
    p.location.trim() === row.location &&
    p.surfaceType === row.material &&
    p.moistureLevel === row.moistureContent
  );
}

async function putQueueEntry(
  db: IDBDatabase,
  entry: SyncQueueEntry,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(QUEUE_STORE, "readwrite");
    const req = tx.objectStore(QUEUE_STORE).put(entry);
    req.onerror = () => reject(req.error);
    tx.oncomplete = () => {
      notifySyncQueueChanged();
      resolve();
    };
  });
}

/**
 * RA-7862 B15 — moisture rows are time-series; after idempotency TTL expires a
 * blind re-POST duplicates. List via export-data and match payload fingerprint.
 */
async function tryClearMoistureViaExportListing(
  db: IDBDatabase,
  entry: SyncQueueEntry,
): Promise<"cleared" | "missing" | "offline"> {
  const readback = await fetchOfflineReplay(
    entry.owner,
    `/api/inspections/${entry.inspectionId}/export-data`,
    { cache: "no-store" },
  );
  if (!readback) return "offline";
  const data = readback.ok ? await readback.json().catch(() => null) : null;
  const readings = data?.moistureReadings;
  if (
    Array.isArray(readings) &&
    readings.some((row: ExportMoistureRow) =>
      moisturePayloadMatchesExport(entry.payload, row),
    )
  ) {
    await removeEntry(db, entry.id);
    return "cleared";
  }
  return "missing";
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
 * Read back before re-POSTing only where the key cannot be trusted: an
 * unconfirmed 2xx, or an entry old enough that its key may have expired.
 * Inside the TTL a retry (409 in flight, 5xx, lost response) is safe to POST,
 * and gating every retry on the read-back left readings unsynced.
 */
function moistureNeedsVerifyBeforePost(
  entry: SyncQueueEntry,
  now: number = Date.now(),
): boolean {
  if (entry.type !== "moisture-reading") return false;
  if (entry.verifyPending === true || Boolean(entry.serverResourceId)) {
    return true;
  }
  const queuedAt = Date.parse(entry.queuedAt);
  return (
    entry.retryCount > 0 &&
    (!Number.isFinite(queuedAt) || now - queuedAt >= MOISTURE_VERIFY_AFTER_MS)
  );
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

    try {
      if (moistureNeedsVerifyBeforePost(entry)) {
        const verify = await tryClearMoistureViaExportListing(db, entry);
        if (verify === "cleared") {
          syncedCount++;
          continue;
        }
        if (verify === "offline") break;
        // "missing": the server does not hold this reading, so POST it. The
        // Idempotency-Key still dedupes a replay inside the TTL. Re-queueing
        // for another read-back here would never POST, and the reading would
        // never sync.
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

      const response = await fetchOfflineReplay(entry.owner, entry.endpoint, {
        method: entry.method,
        headers,
        body: JSON.stringify(entry.payload),
      });

      if (!response) break;
      if (response.ok) {
        if (entry.type === "moisture-reading") {
          const posted = await response.json().catch(() => null);
          const serverResourceId =
            typeof posted?.moistureReading?.id === "string"
              ? posted.moistureReading.id
              : undefined;
          // A 2xx naming the committed row is the server's own confirmation.
          // Only an unconfirmed 2xx falls back to the export-data read-back,
          // whose fingerprint match is too strict to gate every success on.
          if (serverResourceId) {
            await removeEntry(db, entry.id);
            syncedCount++;
            continue;
          }
          const verify = await tryClearMoistureViaExportListing(db, {
            ...entry,
            serverResourceId,
          });
          if (verify === "cleared") {
            syncedCount++;
            continue;
          }
          if (verify === "offline") break;
          await putQueueEntry(db, {
            ...entry,
            serverResourceId,
            verifyPending: true,
            retryCount: entry.retryCount + 1,
            lastAttemptAt: new Date().toISOString(),
          });
          continue;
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
          await incrementRetry(db, entry);
        } else {
          await storeConflict(db, entry, serverPayload);
          await removeEntry(db, entry.id);
        }
      } else if (
        entry.type === "sketch-save" &&
        isPermanentRejection(response.status)
      ) {
        // RA-8242 - the server will never accept this payload (for example
        // two rooms sharing one id). Stop replaying it, keep the technician's
        // work in the failed list (retry, export, discard) and say so.
        await markEntryFailed(db, entry.id, response.status);
        announceSketchRejection(entry, response.status);
      } else {
        // Retriable error
        await incrementRetry(db, entry);
      }
    } catch {
      // A sign-out must not consume retries or discard work.
      if (ownsOfflineEntry(entry)) await incrementRetry(db, entry);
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
  return new Promise((resolve, reject) => {
    const tx = db.transaction(QUEUE_STORE, "readwrite");
    const req = tx.objectStore(QUEUE_STORE).delete(id);
    req.onerror = () => reject(req.error);
    tx.oncomplete = () => { notifySyncQueueChanged(); resolve(); };
  });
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

function announceSketchRejection(entry: SyncQueueEntry, status: number): void {
  const payload = entry.payload as Partial<SketchSavePayload> | null;
  const floor = payload?.floorLabel ?? `Floor ${payload?.floorNumber ?? "?"}`;
  toast.error(
    `${floor} is not saved. The server rejected it (error ${status}) and will not accept it as it is. ` +
      "Your work is kept on this device under Sync failed. Fix the problem, then press Retry, or export it.",
    { id: `sketch-rejected-${entry.id}`, duration: 15000 },
  );
}

async function markEntryFailed(
  db: IDBDatabase,
  id: string,
  rejectedStatus?: number,
): Promise<void> {
  const entry = await new Promise<SyncQueueEntry>((resolve, reject) => {
    const tx = db.transaction(QUEUE_STORE, "readonly");
    const req = tx.objectStore(QUEUE_STORE).get(id);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  // RA-8056: the entry was removed while its replay was in flight (a live
  // save superseded it). There is nothing left to keep.
  if (!entry) return;

  return new Promise((resolve, reject) => {
    const tx = db.transaction(QUEUE_STORE, "readwrite");
    const req = tx.objectStore(QUEUE_STORE).put({
      ...entry,
      status: "failed",
      ...(rejectedStatus !== undefined ? { rejectedStatus } : {}),
    });
    req.onerror = () => reject(req.error);
    tx.oncomplete = () => { notifySyncQueueChanged(); resolve(); };
  });
}

async function incrementRetry(
  db: IDBDatabase,
  entry: SyncQueueEntry,
): Promise<void> {
  const backoffMs =
    RETRY_BACKOFF_MS[Math.min(entry.retryCount, RETRY_BACKOFF_MS.length - 1)];
  const nextAttempt = new Date(Date.now() + backoffMs).toISOString();

  return new Promise((resolve, reject) => {
    const tx = db.transaction(QUEUE_STORE, "readwrite");
    const req = tx.objectStore(QUEUE_STORE).put({
      ...entry,
      retryCount: entry.retryCount + 1,
      lastAttemptAt: new Date().toISOString(),
      nextAttemptAt: nextAttempt,
    });
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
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
