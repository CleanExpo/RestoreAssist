"use client";

import { useCallback, useEffect, useState } from "react";
import { EvidenceQueueRecovery } from "@/components/inspection/EvidenceQueueRecovery";
import { getFailedEntries } from "@/lib/nir-sync-queue";
import { OFFLINE_CONTEXT_EVENT } from "@/lib/offline/account-boundary";
import { SYNC_QUEUE_CHANGED_EVENT } from "@/lib/offline/sync-status-event";

/**
 * Readings that won't be sent until somebody looks at them, for every job. A
 * job that was deleted or moved can't be opened, so they can't only be there.
 */
export function StoppedReadings() {
  const [jobIds, setJobIds] = useState<string[]>([]);

  const refresh = useCallback(() => {
    getFailedEntries()
      .then((entries) => {
        const readings = entries.filter(({ type }) => type === "moisture-reading" || type === "environmental-data");
        setJobIds([...new Set(readings.map(({ inspectionId }) => inspectionId))]);
      })
      .catch(() => setJobIds([]));
  }, []);

  useEffect(() => {
    refresh();
    const events = [SYNC_QUEUE_CHANGED_EVENT, OFFLINE_CONTEXT_EVENT];
    for (const name of events) window.addEventListener(name, refresh);
    return () => {
      for (const name of events) window.removeEventListener(name, refresh);
    };
  }, [refresh]);

  return jobIds.map((id) => <EvidenceQueueRecovery key={id} inspectionId={id} />);
}
