"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { getPendingEntries } from "@/lib/nir-sync-queue";
import { OFFLINE_CONTEXT_EVENT, getOfflineOwner } from "@/lib/offline/account-boundary";
import { onSyncQueueChanged } from "@/lib/offline/sync-status-event";

export interface QueuedReadings {
  /**
   * How many of the job's moisture readings are saved on this device but not
   * yet on the job, failed ones included. Null while nobody knows: during a
   * look, and after one that failed. Never taken for none.
   */
  count: number | null;
  /** The last look failed, so the person has to be told and can look again. */
  failed: boolean;
  /**
   * Looks again now and gives the answer: null when it can't be read, or when
   * something changed during the look, so the answer may already be old.
   */
  look: () => Promise<number | null>;
}

export function useQueuedReadings(inspectionId: string): QueuedReadings {
  const [state, setState] = useState<{ count: number | null; failed: boolean }>({
    count: null,
    failed: false,
  });
  // Only the newest look may answer; leaving the page ends them all.
  const newest = useRef(0);
  const look = useCallback(async (): Promise<number | null> => {
    const request = ++newest.current;
    // The old answer stops counting the moment something may have changed.
    setState({ count: null, failed: false });
    let count: number | null = null;
    try {
      // Entries belong to an account, and only the confirmed one's come back.
      // Until it is confirmed, or if it changes meanwhile, an empty list says
      // nothing about what is waiting here.
      const owner = getOfflineOwner();
      // Asked for one job, this returns every entry, whatever its state.
      const entries = await getPendingEntries(inspectionId);
      if (owner && getOfflineOwner() === owner) {
        count = entries.filter((entry) => entry.type === "moisture-reading").length;
      }
    } catch {
      // A browser with no store at all can't be holding a reading.
      if (typeof indexedDB === "undefined") count = 0;
    }
    if (request !== newest.current) return null;
    setState({ count, failed: count === null });
    return count;
  }, [inspectionId]);

  useEffect(() => {
    const onChange = () => void look();
    onChange();
    const stop = onSyncQueueChanged(onChange);
    window.addEventListener("focus", onChange);
    window.addEventListener(OFFLINE_CONTEXT_EVENT, onChange);
    return () => {
      newest.current += 1;
      stop();
      window.removeEventListener("focus", onChange);
      window.removeEventListener(OFFLINE_CONTEXT_EVENT, onChange);
    };
  }, [look]);

  return { ...state, look };
}
