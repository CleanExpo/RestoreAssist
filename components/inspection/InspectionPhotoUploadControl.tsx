"use client";

import { useRef, useState } from "react";
import toast from "react-hot-toast";
import { PhotoUploadError, prepareInspectionPhoto, uploadInspectionPhoto } from "@/lib/inspection-photo-upload";
import { queueEvidenceUpload } from "@/lib/evidence-upload-queue";
import { FINISHED_JOB_KEPT_ON_DEVICE } from "@/lib/inspections/finished-job";
import { beginCapture, CaptureAccountChangedError, sendAs, type CaptureOwner } from "@/lib/offline/account-boundary";

/** How many photos upload at once when several are picked (RA-8534). */
export const PHOTO_UPLOAD_CONCURRENCY = 3;

type PendingPhoto = {
  key: string;
  file: File;
  prepared: boolean;
  error: string | null;
  /** Who chose the photo, fixed when it was chosen (RA-7968). */
  capturedBy: CaptureOwner;
};

/** Shares truthful upload/readback and in-page retry across both photo screens. */
export function InspectionPhotoUploadControl({
  inspectionId,
  onVerified,
  label = "Upload Photo",
  multiple = false,
}: {
  inspectionId: string;
  onVerified: (photo: { id: string; url: string; [key: string]: unknown }) => void;
  label?: string;
  multiple?: boolean;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const busyRef = useRef(false);
  /** When the first attempt that may have delivered a photo started, by key. */
  const uncertainSince = useRef(new Map<string, string>());
  const [busy, setBusy] = useState(false);
  const [pending, setPending] = useState<PendingPhoto[]>([]);

  async function attempt(entry: PendingPhoto) {
    let file = entry.file;
    let prepared = entry.prepared;
    const update = (change: Partial<PendingPhoto>) =>
      setPending((rows) => rows.map((row) => row.key === entry.key ? { ...row, ...change } : row));
    const remove = () => setPending((rows) => rows.filter((row) => row.key !== entry.key));
    const keepOnDevice = async (reason: string, finishedJob = false) => {
      try {
        await queueEvidenceUpload({
          inspectionId,
          blob: file,
          filename: file.name,
          mimeType: file.type,
          directRetryKey: entry.key,
          liveSentAt: uncertainSince.current.get(entry.key),
          finishedJobRefusal: finishedJob || undefined,
          capturedBy: entry.capturedBy,
        });
        // One message, however many photos of this job were refused.
        if (finishedJob) toast.error(FINISHED_JOB_KEPT_ON_DEVICE, { id: `finished-job-${inspectionId}` });
        remove();
      } catch (queueError) {
        const detail = queueError instanceof Error ? queueError.message : "Could not save locally";
        update({ file, prepared, error: `${reason}. ${detail}` });
      }
    };
    let sentAt: string | undefined;
    try {
      if (!entry.prepared) {
        file = await prepareInspectionPhoto(file);
        prepared = true;
        update({ file, prepared });
      }
      sentAt = new Date().toISOString();
      const saved = await uploadInspectionPhoto(inspectionId, file, entry.key, sendAs(entry.capturedBy));
      onVerified(saved);
      remove();
    } catch (cause) {
      if (cause instanceof CaptureAccountChangedError) {
        // Someone else signed in since: not theirs to send, so it waits on the
        // device for the person who chose it.
        await keepOnDevice("The account on this device changed");
        return;
      }
      const message = cause instanceof Error ? cause.message : "Photo upload failed";
      const uncertain = !(cause instanceof PhotoUploadError) || cause.queueable;
      const finishedJob = cause instanceof PhotoUploadError && cause.finishedJob;
      if (sentAt && uncertain && !uncertainSince.current.has(entry.key)) {
        uncertainSince.current.set(entry.key, sentAt);
      }
      if (prepared && (uncertain || finishedJob)) await keepOnDevice(message, finishedJob);
      else update({ file, prepared, error: message });
    }
  }

  async function run(entries: PendingPhoto[]) {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      // A small pool: up to PHOTO_UPLOAD_CONCURRENCY photos in flight. attempt()
      // records its own failure against that photo and never throws, so one
      // failed photo does not stop the rest.
      let next = 0;
      const worker = async () => {
        while (next < entries.length) {
          const entry = entries[next++];
          await attempt(entry);
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(PHOTO_UPLOAD_CONCURRENCY, entries.length) }, worker),
      );
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  function select(files: FileList | null) {
    if (!files?.length) return;
    const capturedBy = beginCapture();
    const rows = Array.from(files).map((file) => ({
      key: `photo-${crypto.randomUUID()}`,
      file,
      prepared: false,
      error: null,
      capturedBy,
    }));
    setPending((current) => [...current, ...rows]);
    void run(rows);
  }

  return (
    <div className="space-y-2">
      <button type="button" onClick={() => inputRef.current?.click()} disabled={busy} className="rounded-lg bg-brand-harbour-600 px-3 py-2 text-sm font-medium text-white disabled:opacity-50">
        {busy ? "Uploading…" : label}
      </button>
      <input ref={inputRef} type="file" accept="image/*" multiple={multiple} aria-label="Choose inspection photos" className="hidden" onChange={(event) => {
        select(event.target.files);
        event.target.value = "";
      }} />
      {pending.length > 0 && (
        <div role="status" className="space-y-2 text-sm">
          {pending.map((entry) => (
            <div key={entry.key} className="rounded border border-amber-500/40 p-2">
              <p>{entry.file.name}: {entry.error ?? "Uploading and verifying…"}</p>
              {entry.error && (
                <button type="button" disabled={busy} onClick={() => void run([entry])} className="mt-1 rounded border px-2 py-1 disabled:opacity-50">Retry this photo</button>
              )}
            </div>
          ))}
          <p>Keep this page open until uploads are verified. If an upload cannot complete, the photo stays available for retry here.</p>
        </div>
      )}
    </div>
  );
}
