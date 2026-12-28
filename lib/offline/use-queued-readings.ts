"use client";

import { useEffect, useState } from "react";
import { getPendingEntries } from "@/lib/nir-sync-queue";
import { SYNC_QUEUE_CHANGED_EVENT } from "@/lib/offline/sync-status-event";

/**
 * How many of a job's moisture readings are saved on this device but not yet on
 * the job, failed ones included. Null until the first look. A device whose
 * store can't be opened holds none.
 */
export function useQueuedReadings(inspectionId: string): number | null {
  const [count, setCount] = useState<number | null>(null);
  useEffect(() => {
    let current = true;
    let newest = 0;
    const look = async () => {
      const request = ++newest;
      // Asked for one job, this returns every entry, whatever its state.
      const entries = await getPendingEntries(inspectionId).catch(() => []);
      if (!current || request !== newest) return;
      setCount(entries.filter((entry) => entry.type === "moisture-reading").length);
    };
    const onChange = () => void look();
    void look();
    window.addEventListener(SYNC_QUEUE_CHANGED_EVENT, onChange);
    window.addEventListener("focus", onChange);
    return () => {
      current = false;
      window.removeEventListener(SYNC_QUEUE_CHANGED_EVENT, onChange);
      window.removeEventListener("focus", onChange);
    };
  }, [inspectionId]);
  return count;
}
