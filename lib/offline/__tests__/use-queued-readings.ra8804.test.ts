// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

type Entry = { type: string; status: string };
const queue = vi.hoisted(() => ({ read: async (): Promise<unknown> => [] }));
vi.mock("@/lib/nir-sync-queue", () => ({ getPendingEntries: () => queue.read() }));

import { SYNC_QUEUE_CHANGED_EVENT } from "@/lib/offline/sync-status-event";
import { useQueuedReadings } from "../use-queued-readings";

const holds = (...entries: Entry[]) => (queue.read = async () => entries);
const waiting: Entry = { type: "moisture-reading", status: "pending" };
const show = () => renderHook(() => useQueuedReadings("job-1")).result;

beforeEach(() => vi.stubGlobal("indexedDB", {}));
afterEach(() => vi.unstubAllGlobals());

it("counts this job's waiting and failed readings, and looks again when the queue changes", async () => {
  holds(waiting, { ...waiting, status: "failed" }, { type: "photo", status: "pending" });
  const result = show();
  expect(result.current.count).toBeNull();
  await waitFor(() => expect(result.current.count).toBe(2));
  holds();
  await act(async () => void window.dispatchEvent(new Event(SYNC_QUEUE_CHANGED_EVENT)));
  await waitFor(() => expect(result.current.count).toBe(0));
});

it("a store that can't be read is unknown, never none, until a look succeeds", async () => {
  queue.read = async () => {
    throw new Error("blocked");
  };
  const result = show();
  await waitFor(() => expect(result.current).toMatchObject({ count: null, failed: true }));
  holds(waiting);
  await act(async () => expect(await result.current.look()).toBe(1));
  expect(result.current).toMatchObject({ count: 1, failed: false });
});

it("a browser with no store at all holds none", async () => {
  vi.stubGlobal("indexedDB", undefined);
  queue.read = async () => {
    throw new Error("no store");
  };
  const result = show();
  await waitFor(() => expect(result.current).toMatchObject({ count: 0, failed: false }));
});

it("an old zero stops counting the moment the person comes back, before the answer arrives", async () => {
  holds();
  const result = show();
  await waitFor(() => expect(result.current.count).toBe(0));
  let answer = (_: Entry[]) => {};
  queue.read = () => new Promise((resolve) => (answer = resolve));
  act(() => void window.dispatchEvent(new Event("focus")));
  expect(result.current.count).toBeNull();
  await act(async () => answer([waiting]));
  expect(result.current.count).toBe(1);
});

it("looks again when another tab changes the queue", async () => {
  holds();
  const result = show();
  await waitFor(() => expect(result.current.count).toBe(0));
  holds(waiting);
  const otherTab = new BroadcastChannel("restoreassist-sync-queue");
  otherTab.postMessage(null);
  await waitFor(() => expect(result.current.count).toBe(1));
  otherTab.close();
});
