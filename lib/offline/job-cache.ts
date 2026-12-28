import { getOfflineOwner, offlineOwnerIsRecent, ownsOfflineEntry, type OfflineOwner } from "./account-boundary";

// IndexedDB cache for the field dashboard active job list.
// Survives page reload and app backgrounding. Written on every successful
// API fetch; read as fallback when the device is offline.

const DB_NAME = "ra-field-cache";
const DB_VERSION = 1;
const STORE = "jobs";
const CACHE_KEY = "active-jobs";

export interface CachedJob {
  id: string;
  inspectionNumber: string;
  propertyAddress: string;
  status: string;
  inspectionDate: string | null;
  moistureReadingCount: number;
  criticalMissing: number;
  readyToLeave: boolean;
}

interface JobCacheEntry {
  owner: OfflineOwner;
  key: string;
  jobs: CachedJob[];
  fetchedAt: string;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = (e.target as IDBOpenDBRequest).result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: "key" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function cacheJobs(jobs: CachedJob[], owner = getOfflineOwner()): Promise<void> {
  if (!owner || !ownsOfflineEntry({ owner })) return;
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      if (!ownsOfflineEntry({ owner })) { resolve(); return; }
      const tx = db.transaction(STORE, "readwrite");
      const entry: JobCacheEntry = {
        key: `${CACHE_KEY}:${JSON.stringify(owner)}`,
        owner,
        jobs,
        fetchedAt: new Date().toISOString(),
      };
      const req = tx.objectStore(STORE).put(entry);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  } catch {
    // Cache write failure is non-fatal — just skip it
  }
}

export async function getCachedJobs(owner = getOfflineOwner()): Promise<{
  jobs: CachedJob[];
  fetchedAt: string | null;
}> {
  // A page can now stay open with no signal for days, so it shows customers'
  // addresses for no longer than a fresh start could (RA-9325).
  if (!owner || !ownsOfflineEntry({ owner }) || !offlineOwnerIsRecent()) {
    return { jobs: [], fetchedAt: null };
  }
  try {
    const db = await openDb();
    const entry = await new Promise<JobCacheEntry | null>((resolve, reject) => {
      const tx = db.transaction(STORE, "readonly");
      const req = tx.objectStore(STORE).get(`${CACHE_KEY}:${JSON.stringify(owner)}`);
      req.onsuccess = () => resolve((req.result as JobCacheEntry) ?? null);
      req.onerror = () => reject(req.error);
    });
    if (!entry || !ownsOfflineEntry(entry)) return { jobs: [], fetchedAt: null };
    return {
      jobs: entry?.jobs ?? [],
      fetchedAt: entry?.fetchedAt ?? null,
    };
  } catch {
    return { jobs: [], fetchedAt: null };
  }
}
