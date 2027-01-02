/**
 * Gap 2 (17/12/2026) — packs for opening an EXISTING job with no signal.
 *
 * A pack is the small, money-free summary GET /api/field/job-packs returns
 * (job number, address, status, reading locations, latest readings). The field
 * dashboard stores packs for the technician's active jobs while online; the
 * offline page reads them back.
 *
 * Every pack is stored and read under one OfflineOwner (lib/offline/ownership),
 * the same boundary as the job list cache (job-cache.ts) and the queues: a
 * pack is only ever returned to the owner it was saved for, and packs older
 * than PACK_MAX_AGE_MS are not shown. BROWSER ONLY.
 */
import { sameOfflineOwner, parseOfflineOwner, type OfflineOwner } from "./ownership";
import { fetchOfflineReplay, ownsOfflineEntry } from "./account-boundary";
import { storeOperation, type StoreSpec } from "./idb-store";

const DB_NAME = "ra-field-job-packs";
const DB_VERSION = 1;
const STORE = "packs";

/** Two days: today's and tomorrow's work, never a stale copy of an old job. */
export const PACK_MAX_AGE_MS = 2 * 24 * 60 * 60 * 1000;

export interface JobPackReading {
  location: string;
  surfaceType: string;
  moistureLevel: number;
  depth: string;
  recordedAt: string;
}

export interface JobPack {
  id: string;
  inspectionNumber: string;
  propertyAddress: string;
  status: string;
  locations: string[];
  recentReadings: JobPackReading[];
}

interface StoredPack {
  key: string;
  owner: OfflineOwner;
  pack: JobPack;
  fetchedAt: string;
}

const keyFor = (owner: OfflineOwner, jobId: string) => `${JSON.stringify(owner)}::${jobId}`;

const SPEC: StoreSpec = { db: DB_NAME, version: DB_VERSION, store: STORE, keyPath: "key" };

/** Is this stored row the owner's, and fresh enough to show? (Pure; exported for tests.) */
export function packVisibleTo(
  row: { owner?: unknown; fetchedAt?: unknown },
  owner: OfflineOwner | null,
  now: number,
): boolean {
  if (!owner || !sameOfflineOwner(parseOfflineOwner(row.owner), owner)) return false;
  const at = typeof row.fetchedAt === "string" ? Date.parse(row.fetchedAt) : NaN;
  return Number.isFinite(at) && now - at <= PACK_MAX_AGE_MS && at - now <= 60_000;
}

/** Replace this owner's packs with a fresh set (jobs no longer active drop out). */
export async function saveJobPacks(owner: OfflineOwner, packs: JobPack[], fetchedAt: string): Promise<void> {
  try {
    const prefix = `${JSON.stringify(owner)}::`;
    const existing = (await storeOperation(SPEC, "readonly", (store) => store.getAll())) as StoredPack[];
    const stale = existing.map((r) => r.key).filter((k) => k.startsWith(prefix));
    await storeOperation(SPEC, "readwrite", (store) => {
      for (const key of stale) store.delete(key);
      let last: IDBRequest = store.count();
      for (const pack of packs) {
        const row: StoredPack = { key: keyFor(owner, pack.id), owner, pack, fetchedAt };
        last = store.put(row);
      }
      return last;
    });
  } catch {
    // Non-fatal: the job simply isn't available offline.
  }
}

/** This owner's fresh packs, newest job number first. */
export async function listJobPacks(owner: OfflineOwner | null, now = Date.now()): Promise<{ pack: JobPack; fetchedAt: string }[]> {
  if (!owner) return [];
  try {
    const rows = (await storeOperation(SPEC, "readonly", (store) => store.getAll())) as StoredPack[];
    return rows
      .filter((r) => packVisibleTo(r, owner, now))
      .map((r) => ({ pack: r.pack, fetchedAt: r.fetchedAt }))
      .sort((a, b) => b.pack.inspectionNumber.localeCompare(a.pack.inspectionNumber));
  } catch {
    return [];
  }
}

/** At most this many jobs are kept offline (the API's own cap). */
export const MAX_OFFLINE_JOBS = 20;

/**
 * Online, after the job list loads: fetch and store packs for those jobs.
 * Only for the verified owner, and dropped if the account changed meanwhile.
 */
export async function refreshJobPacks(owner: OfflineOwner | null, jobIds: string[]): Promise<void> {
  if (!owner || jobIds.length === 0 || !ownsOfflineEntry({ owner })) return;
  const ids = jobIds.slice(0, MAX_OFFLINE_JOBS).map(encodeURIComponent).join(",");
  try {
    const res = await fetchOfflineReplay(owner, `/api/field/job-packs?ids=${ids}`, { cache: "no-store" });
    if (!res?.ok) return;
    const body = await res.json();
    const packs = Array.isArray(body?.data?.packs) ? (body.data.packs as JobPack[]) : [];
    if (!ownsOfflineEntry({ owner })) return;
    await saveJobPacks(owner, packs, typeof body?.data?.fetchedAt === "string" ? body.data.fetchedAt : new Date().toISOString());
  } catch {
    // Offline packs are a convenience; the list itself already loaded.
  }
}
