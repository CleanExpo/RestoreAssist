// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";

const queue = vi.hoisted(() => ({ entries: [] as Array<{ type: string; status: string }>, down: false }));
vi.mock("@/lib/nir-sync-queue", () => ({
  getPendingEntries: async () => {
    if (queue.down) throw new Error("no store");
    return queue.entries;
  },
}));

import { SYNC_QUEUE_CHANGED_EVENT } from "@/lib/offline/sync-status-event";
import { useQueuedReadings } from "../use-queued-readings";

it("counts this job's waiting and failed readings, and looks again when the queue changes", async () => {
  queue.entries = [
    { type: "moisture-reading", status: "pending" },
    { type: "moisture-reading", status: "failed" },
    { type: "photo", status: "pending" },
  ];
  const { result } = renderHook(() => useQueuedReadings("job-1"));
  expect(result.current).toBeNull();
  await waitFor(() => expect(result.current).toBe(2));
  queue.entries = [];
  await act(async () => void window.dispatchEvent(new Event(SYNC_QUEUE_CHANGED_EVENT)));
  await waitFor(() => expect(result.current).toBe(0));
});

it("a device with no store holds none", async () => {
  queue.down = true;
  const { result } = renderHook(() => useQueuedReadings("job-1"));
  await waitFor(() => expect(result.current).toBe(0));
});
