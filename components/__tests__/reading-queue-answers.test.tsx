// @vitest-environment jsdom
/** What the queue does with each answer to a reading, and what the technician can then do. */
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installFakeIndexedDB } from "@/lib/__tests__/helpers/fake-indexeddb";

const A = { userId: "user-a", organizationId: "org-a", workspaceId: "ws-a", workspaceOwnerId: "user-a" };
let uninstall: () => void;
let answer: () => Response;
let context: () => Response;
let queue: typeof import("@/lib/nir-sync-queue");
let boundary: typeof import("@/lib/offline/account-boundary");

const offline = () => new Response("{}", { status: 503, headers: { "X-NIR-Offline": "true" } });

beforeEach(async () => {
  vi.resetModules();
  uninstall = installFakeIndexedDB();
  context = () => new Response(JSON.stringify({ owner: A, serverTime: Date.now() }));
  vi.stubGlobal("fetch", vi.fn(async (url: string) => (url === "/api/auth/offline-context" ? context() : answer())));
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
  Object.defineProperty(navigator, "locks", {
    configurable: true, value: { request: vi.fn(async (_n, _o, work) => work()) },
  });
  queue = await import("@/lib/nir-sync-queue");
  boundary = await import("@/lib/offline/account-boundary");
  boundary.setOfflineSession(A.userId);
  await boundary.refreshOfflineOwner();
  await queue.queueOfflineReading({
    inspectionId: "job-1", openedFor: A, payload: { location: "Wall", surfaceType: "timber", moistureLevel: 12 },
  });
});

afterEach(() => {
  cleanup();
  uninstall();
  vi.unstubAllGlobals();
});

it("a dropped signal uses up none of a reading's tries", async () => {
  answer = offline;
  for (let i = 0; i < 7; i += 1) await queue.drainQueue();
  expect(await queue.getFailedEntries()).toEqual([]);
  expect((await queue.getPendingEntries("job-1"))[0]).toMatchObject({ retryCount: 0 });
  answer = () => new Response(JSON.stringify({ moistureReading: { id: "r1" } }), { status: 201 });
  expect(await queue.drainQueue()).toBe(1);
});

it("a dropped signal leaves the verified account as it was", async () => {
  context = offline;
  expect(await boundary.refreshOfflineOwner()).toBeNull();
  expect(boundary.getOfflineOwner()).toMatchObject(A);
});

it("a reading for a job that is gone is kept, explained and removable without opening the job", async () => {
  answer = () => new Response("{}", { status: 404 });
  await queue.drainQueue();
  expect(await queue.getFailedEntries()).toHaveLength(1);
  const { StoppedReadings } = await import("@/components/inspection/StoppedReadings");
  render(<StoppedReadings />);
  expect(await screen.findByText(/job can't be found/)).toBeInTheDocument();
  vi.stubGlobal("confirm", () => true);
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Remove this copy" })); });
  await waitFor(() => expect(screen.queryByText(/job can't be found/)).toBeNull());
  expect(await queue.getFailedEntries()).toEqual([]);
});
