"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  getQueuedEvidenceForInspection,
  retryQueuedEvidence,
  type EvidenceQueueEntry,
} from "@/lib/evidence-upload-queue";
import {
  getFailedEntries,
  isParkedByFinishedJob,
  mayAlreadyBeOnJob,
  readingMoment,
  removeFailedEntry,
  retryFailedEntry,
  retryQuestions,
  type RetryQuestions,
  type SyncQueueEntry,
} from "@/lib/nir-sync-queue";
import {
  FINISHED_JOB_KEPT_ON_DEVICE,
  FINISHED_JOB_MAY_BE_ON_JOB,
  READING_MAY_BE_ON_JOB,
  REMOVE_READING_COPY,
  REMOVE_WRONG_TIME_COPY,
  checkReadingTime,
  readingRefused,
} from "@/lib/inspections/finished-job";
import { saveFileCopy } from "@/lib/save-file-copy";
import { SYNC_QUEUE_CHANGED_EVENT } from "@/lib/offline/sync-status-event";
import { OFFLINE_CONTEXT_EVENT, ownsOfflineEntry } from "@/lib/offline/account-boundary";

const VERIFY_ACCOUNT = "Verify your account to view saved device photos. Existing uploads remain on this device.";

function rejectedStatus(status?: number): boolean {
  return typeof status === "number" && status >= 400 && status < 500 && status !== 408 && status !== 429;
}

function rejectionMessage(status: number): string {
  if (status === 401) {
    return `Upload needs account verification. Sign in as the original account before retrying. The saved copy remains on this device.`;
  }
  if (status === 403) {
    // RA-8637: the server refused this account, so signing in again as the same account cannot help.
    return "Upload refused. The signed-in account does not have access to this job. The saved copy remains on this device; ask the job owner for access.";
  }
  if (status === 409) {
    return "Upload conflict. Check the job photo list and keep this saved copy; do not choose the same photo again until the conflict is resolved.";
  }
  if (status === 413) {
    return "Photo is too large. Save a backup and choose a smaller copy. This saved copy remains on this device.";
  }
  return `Upload rejected. Save a backup and check the photo format or job details. This saved copy remains on this device.`;
}

function readbackMessage(status?: number): string {
  if (status === 401) return `Upload accepted, but account verification blocked job readback. Sign in as the original account and retry; the saved copy remains on this device.`;
  if (status === 403) return "Upload accepted, but the signed-in account does not have access to this job, so it cannot be read back. The saved copy remains on this device; ask the job owner for access.";
  return `Upload may have succeeded, but this photo is not verified in the job list. Keep the saved copy and retry verification before choosing the same photo again.`;
}

function entryStatusMessage(entry: EvidenceQueueEntry): string {
  if (entry.finishedJobRefusal) {
    return entry.postAttemptedAt
      ? `${FINISHED_JOB_KEPT_ON_DEVICE} ${FINISHED_JOB_MAY_BE_ON_JOB}`
      : FINISHED_JOB_KEPT_ON_DEVICE;
  }
  if (entry.mayBeOnJob) return FINISHED_JOB_MAY_BE_ON_JOB;
  if (entry.readbackPending && rejectedStatus(entry.lastStatus)) {
    return `${readbackMessage(entry.readbackStatus)} A later upload retry was rejected. Save a backup and check the job photo list and photo details before retrying.`;
  }
  if (entry.readbackPending) return readbackMessage(entry.readbackStatus);
  if (rejectedStatus(entry.lastStatus)) return rejectionMessage(entry.lastStatus!);
  if (entry.retryCount >= 5) return `Needs attention. Save a backup and check the job photo list.`;
  return "Waiting to sync";
}

function readingName(entry: SyncQueueEntry): string {
  const payload = (entry.payload ?? {}) as Record<string, unknown>;
  return entry.type === "environmental-data"
    ? `Environmental reading: ${payload.ambientTemperature}°C, ${payload.humidityLevel}% humidity`
    : `Moisture reading: ${payload.location}, ${payload.moistureLevel}%`;
}

function readingStatusMessage(entry: SyncQueueEntry): string {
  if (entry.checkTime) {
    const shown = new Date(readingMoment(entry).takenAt).toLocaleString(undefined, {
      dateStyle: "medium",
      timeStyle: "medium",
    });
    const message = checkReadingTime(shown);
    return mayAlreadyBeOnJob(entry) ? `${message} ${READING_MAY_BE_ON_JOB}` : message;
  }
  const mayBeOnJob = mayAlreadyBeOnJob(entry);
  if (isParkedByFinishedJob(entry)) {
    return mayBeOnJob
      ? `${FINISHED_JOB_KEPT_ON_DEVICE} ${READING_MAY_BE_ON_JOB}`
      : FINISHED_JOB_KEPT_ON_DEVICE;
  }
  if (mayBeOnJob) return READING_MAY_BE_ON_JOB;
  if (entry.rejectedStatus !== undefined) return readingRefused(entry.rejectedStatus);
  return "Needs attention. This reading is still saved on this device.";
}

/** Keeps parked photos and readings visible on their job. They remain in
 * IndexedDB until an owner-verified upload succeeds. The one exception is a
 * reading that may already be on the job, whose time can't be trusted, or that the
 * server refused: the user can remove it. */
export function EvidenceQueueRecovery({ inspectionId, onSynced }: { inspectionId: string; onSynced?: () => void }) {
  const [entries, setEntries] = useState<EvidenceQueueEntry[]>([]);
  const [readings, setReadings] = useState<SyncQueueEntry[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState<string | null>(null);
  const previousIds = useRef<string[] | null>(null);
  const onSyncedRef = useRef(onSynced);
  onSyncedRef.current = onSynced;
  // Only the newest read may set the list: an older one can belong to the
  // account that has just been signed out.
  const latestRead = useRef(0);

  const refresh = useCallback(async (): Promise<EvidenceQueueEntry[] | undefined> => {
    const read = ++latestRead.current;
    try {
      const [current, failed] = await Promise.all([
        getQueuedEvidenceForInspection(inspectionId),
        getFailedEntries(inspectionId),
      ]);
      if (read !== latestRead.current) return;
      const ids = current.map((entry) => entry.id);
      if (previousIds.current?.some((id) => !ids.includes(id))) onSyncedRef.current?.();
      previousIds.current = ids;
      setEntries(current);
      // Refused sketches are listed in the sketch editor, under Sync failed.
      setReadings(failed.filter((entry) => entry.type === "moisture-reading" || entry.type === "environmental-data"));
      setError(null);
      return current;
    } catch (cause) {
      if (read !== latestRead.current) return;
      previousIds.current = null;
      setEntries([]);
      setReadings([]);
      setError(cause instanceof Error && /verify your account/i.test(cause.message)
        ? VERIFY_ACCOUNT
        : "Could not read saved photo uploads on this device. Existing uploads were preserved.");
    }
  }, [inspectionId]);

  useEffect(() => {
    void refresh();
    const contextChanged = () => {
      previousIds.current = null;
      setEntries([]);
      setReadings([]);
      void refresh();
    };
    window.addEventListener(SYNC_QUEUE_CHANGED_EVENT, refresh);
    window.addEventListener(OFFLINE_CONTEXT_EVENT, contextChanged);
    return () => {
      window.removeEventListener(SYNC_QUEUE_CHANGED_EVENT, refresh);
      window.removeEventListener(OFFLINE_CONTEXT_EVENT, contextChanged);
    };
  }, [refresh]);

  async function retry(entry: EvidenceQueueEntry) {
    setRetrying(entry.id);
    try {
      const uploaded = await retryQueuedEvidence(entry.id, inspectionId);
      const current = await refresh();
      const stillQueued = current?.find((row) => row.id === entry.id);
      if (uploaded === 0 && stillQueued) {
        setError(entryStatusMessage(stillQueued));
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Retry failed. The photo remains saved on this device.");
    } finally {
      setRetrying(null);
    }
  }

  async function retryReading(entry: SyncQueueEntry, asked: RetryQuestions) {
    if (!navigator.locks?.request) {
      setError("Automatic retry is unavailable in this browser. Save a backup and enter the reading on the job. The saved copy remains on this device.");
      return;
    }
    setRetrying(entry.id);
    try {
      if (!(await retryFailedEntry(entry.id, asked))) await refresh();
    } catch {
      setError("Retry failed. The reading remains saved on this device.");
    } finally {
      setRetrying(null);
    }
  }

  async function removeReading(entry: SyncQueueEntry) {
    if (!window.confirm(mayAlreadyBeOnJob(entry) ? REMOVE_READING_COPY : REMOVE_WRONG_TIME_COPY)) return;
    try {
      await removeFailedEntry(entry.id);
      await refresh();
    } catch {
      setError("Could not remove the reading. It remains saved on this device.");
    }
  }

  function saveBackup(entry: { owner?: EvidenceQueueEntry["owner"] }, blob: Blob, filename: string) {
    if (!ownsOfflineEntry(entry)) {
      setEntries([]);
      setReadings([]);
      setError(VERIFY_ACCOUNT);
      return;
    }
    saveFileCopy(blob, filename);
  }

  const total = entries.length + readings.length;
  if (!error && total === 0) return null;
  return (
    <section aria-label="Saved on this device" className="mb-4 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-sm">
      <h4 className="font-semibold">Saved on this device ({total})</h4>
      <p className="mt-1">These are not attached to the job yet. Keep this device until each one appears on the job.</p>
      {entries.length > 0 && !navigator.locks?.request && <p className="mt-1">Automatic queue replay is unavailable in this browser. Save a backup, upload it from the job photo screen, and confirm it appears there before clearing this device.</p>}
      {error && <p role="alert" className="mt-2 text-red-600">{error}</p>}
      <ul className="mt-2 space-y-2">
        {entries.map((entry) => (
          <li key={entry.id} className="flex flex-wrap items-center gap-2 rounded border border-amber-500/20 p-2">
            <span className="min-w-0 flex-1 truncate">{entry.filename}</span>
            <span>{entryStatusMessage(entry)}</span>
            <button type="button" onClick={() => void retry(entry)} disabled={retrying !== null || !navigator.onLine} className="rounded border px-2 py-1 disabled:opacity-50">
              {retrying === entry.id ? "Retrying…" : "Retry upload"}
            </button>
            <button type="button" onClick={() => saveBackup(entry, entry.blob, entry.filename)} className="rounded border px-2 py-1">Save backup</button>
          </li>
        ))}
        {readings.map((entry) => ({ entry, asked: retryQuestions(entry) })).map(({ entry, asked }) => (
          <li key={entry.id} className="flex flex-wrap items-center gap-2 rounded border border-amber-500/20 p-2">
            <span className="min-w-0 flex-1 truncate">{readingName(entry)}</span>
            <span>{readingStatusMessage(entry)}</span>
            <button type="button" onClick={() => void retryReading(entry, asked)} disabled={retrying !== null || !navigator.onLine} className="rounded border px-2 py-1 disabled:opacity-50">
              {retrying === entry.id ? "Retrying…" : "Retry reading"}
            </button>
            <button
              type="button"
              onClick={() => saveBackup(
                entry,
                new Blob([JSON.stringify({ type: entry.type, savedAt: entry.queuedAt, ...readingMoment(entry), timeConfirmed: entry.timeConfirmed === true, reading: entry.payload }, null, 2)], { type: "application/json" }),
                `reading-${entry.id}.json`,
              )}
              className="rounded border px-2 py-1"
            >
              Save backup
            </button>
            {(mayAlreadyBeOnJob(entry) || entry.checkTime || (entry.rejectedStatus !== undefined && !isParkedByFinishedJob(entry))) && (
              <button type="button" onClick={() => void removeReading(entry)} disabled={retrying !== null} className="rounded border px-2 py-1 disabled:opacity-50">
                {mayAlreadyBeOnJob(entry) ? "It is on the job, remove this copy" : "Remove this copy"}
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}
