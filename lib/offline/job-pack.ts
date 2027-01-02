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
  /** What the meter counts in. Packs kept before this was sent have none. */
  unit?: string | null;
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

/**
 * Replace this owner's packs with a fresh set (jobs no longer active drop out).
 * With `partial`, more of the list is still to come, so nothing drops out yet.
 */
export async function saveJobPacks(owner: OfflineOwner, packs: JobPack[], fetchedAt: string, partial = false): Promise<void> {
  try {
    const prefix = `${JSON.stringify(owner)}::`;
    const existing = (await storeOperation(SPEC, "readonly", (store) => store.getAll())) as StoredPack[];
    // Anyone's that are too old to be shown go too: they hold people's addresses.
    const tooOld = (r: StoredPack) => !(Date.now() - Date.parse(r.fetchedAt) <= PACK_MAX_AGE_MS);
    const stale = existing.filter((r) => tooOld(r) || (!partial && r.key.startsWith(prefix))).map((r) => r.key);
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

/** The API answers for this many jobs at a time. */
const JOBS_PER_REQUEST = 20;

/**
 * Online, after the job list loads: fetch and store packs for those jobs.
 * Only for the verified owner, and dropped if the account changed meanwhile.
 */
export async function refreshJobPacks(owner: OfflineOwner | null, jobIds: string[]): Promise<void> {
  if (!owner || !ownsOfflineEntry({ owner })) return;
  // Every job on the list is kept: the older ones are those most often gone
  // back to. With none on the list, the ones kept before are cleared.
  const packs: JobPack[] = [];
  let fetchedAt = new Date().toISOString();
  try {
    for (let from = 0; from < jobIds.length; from += JOBS_PER_REQUEST) {
      const ids = jobIds.slice(from, from + JOBS_PER_REQUEST).map(encodeURIComponent).join(",");
      const res = await fetchOfflineReplay(owner, `/api/field/job-packs?ids=${ids}`, { cache: "no-store" });
      // What has come so far is kept, and so is everything kept before.
      if (!res?.ok) return;
      const body = await res.json();
      if (!Array.isArray(body?.data?.packs)) return;
      const batch = body.data.packs as JobPack[];
      packs.push(...batch);
      // All of them are as old as the first answer.
      if (from === 0 && typeof body.data.fetchedAt === "string") fetchedAt = body.data.fetchedAt;
      if (!ownsOfflineEntry({ owner })) return;
      if (from + JOBS_PER_REQUEST < jobIds.length) await saveJobPacks(owner, batch, fetchedAt, true);
    }
    if (!ownsOfflineEntry({ owner })) return;
    await saveJobPacks(owner, packs, fetchedAt);
  } catch {
    // Offline packs are a convenience; the list itself already loaded.
  }
}
