// @vitest-environment jsdom
/**
 * Gap 2 (17/12/2026) — open an existing job with no signal.
 *
 *   1. job packs are kept per account and only shown to that account, and
 *      only while fresh;
 *   2. a reading saved from the offline page (cold start, device copy of the
 *      identity) is queued under that account only;
 *   3. it is sent exactly once, and only after that same account is verified
 *      online again.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installFakeIndexedDB } from "@/lib/__tests__/helpers/fake-indexeddb";

const A = { userId: "user-a", organizationId: "org-a", workspaceId: "ws-a", workspaceOwnerId: "user-a" };
const B = { userId: "user-b", organizationId: "org-b", workspaceId: "ws-b", workspaceOwnerId: "user-b" };
const pack = (id: string) => ({
  id,
  inspectionNumber: `NIR-2026-12-${id}`,
  propertyAddress: `${id} Example St`,
  status: "IN_PROGRESS",
  locations: ["Wall - bathroom"],
  recentReadings: [],
});

let uninstall: () => void;
let serverOwner: typeof A | null;
const posted: Array<{ url: string; key: string | null }> = [];
const fetchMock = vi.fn();

type Boundary = typeof import("@/lib/offline/account-boundary");
type Packs = typeof import("@/lib/offline/job-pack");
type Queue = typeof import("@/lib/nir-sync-queue");
let boundary: Boundary;
let packs: Packs;
let queue: Queue;

async function load() {
  vi.resetModules();
  vi.doMock("react-hot-toast", () => ({ default: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));
  boundary = await import("@/lib/offline/account-boundary");
  packs = await import("@/lib/offline/job-pack");
  queue = await import("@/lib/nir-sync-queue");
}

beforeEach(async () => {
  uninstall = installFakeIndexedDB();
  serverOwner = A;
  posted.length = 0;
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === "/api/auth/offline-context") {
      return new Response(JSON.stringify({ owner: serverOwner, serverTime: Date.now() }), { status: serverOwner ? 200 : 401 });
    }
    if (url.endsWith("/moisture") && init?.method === "POST") {
      posted.push({ url, key: new Headers(init.headers).get("Idempotency-Key") });
      return new Response(JSON.stringify({ moistureReading: { id: "mr-1" } }), { status: 201 });
    }
    return new Response("{}", { status: 404 });
  });
  vi.stubGlobal("fetch", fetchMock);
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: { request: vi.fn(async (_n, _o, work) => work()) },
  });
  await load();
});

afterEach(() => {
  uninstall();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function signInOnline(owner = A) {
  serverOwner = owner;
  boundary.setOfflineSession(owner.userId);
  expect(await boundary.refreshOfflineOwner()).toEqual(owner);
  await new Promise((r) => setTimeout(r, 0));
}

describe("job packs", () => {
  it("are shown only to the account they were saved for", async () => {
    await packs.saveJobPacks(A, [pack("1"), pack("2")], new Date().toISOString());
    await packs.saveJobPacks(B, [pack("9")], new Date().toISOString());
    expect((await packs.listJobPacks(A)).map((p) => p.pack.id).sort()).toEqual(["1", "2"]);
    expect((await packs.listJobPacks(B)).map((p) => p.pack.id)).toEqual(["9"]);
    expect(await packs.listJobPacks(null)).toEqual([]);
  });

  it("a fresh save replaces that account's set and leaves the other's", async () => {
    await packs.saveJobPacks(A, [pack("1"), pack("2")], new Date().toISOString());
    await packs.saveJobPacks(B, [pack("9")], new Date().toISOString());
    await packs.saveJobPacks(A, [pack("3")], new Date().toISOString());
    expect((await packs.listJobPacks(A)).map((p) => p.pack.id)).toEqual(["3"]);
    expect((await packs.listJobPacks(B)).map((p) => p.pack.id)).toEqual(["9"]);
  });

  it("are hidden once older than two days", async () => {
    const old = new Date(Date.now() - packs.PACK_MAX_AGE_MS - 1000).toISOString();
    await packs.saveJobPacks(A, [pack("1")], old);
    expect(await packs.listJobPacks(A)).toEqual([]);
  });
});

describe("a reading saved on the offline page", () => {
  const payload = { location: "Wall - bathroom", surfaceType: "plasterboard", moistureLevel: 24, depth: "Surface" };

  it("is queued for the device's account after a cold start, and refused for another", async () => {
    await signInOnline(A);
    await load(); // cold start: nothing verified in memory
    expect(boundary.getOfflineOwner()).toBeNull();
    const actor = await boundary.resolveOfflineActor();
    expect(actor).toEqual(A);

    await queue.queueOfflineReading({ inspectionId: "job-1", payload, openedFor: A });
    expect(await queue.countQueuedForOwner(A, "job-1")).toBe(1);
    expect(await queue.countQueuedForOwner(B, "job-1")).toBe(0);

    await expect(
      queue.queueOfflineReading({ inspectionId: "job-1", payload, openedFor: B }),
    ).rejects.toThrow(/Nothing was saved/);
    expect(await queue.countQueuedForOwner(A, "job-1")).toBe(1);
  });

  it("keeps the time it was taken, for the clock check when it is sent (RA-9362)", async () => {
    await signInOnline(A);
    await load();
    const before = Date.now();
    await queue.queueOfflineReading({ inspectionId: "job-1", payload, openedFor: A });
    await signInOnline(A); // entries are only read back for a verified account
    const [entry] = await queue.getPendingEntries();
    expect(Date.parse(entry.takenAt ?? "")).toBeGreaterThanOrEqual(before);
  });

  it("is sent only after that account is verified again, once, with its key", async () => {
    await signInOnline(A);
    await load();
    const id = await queue.queueOfflineReading({ inspectionId: "job-1", payload, openedFor: A });

    // Not verified yet: nothing leaves the device.
    await queue.drainQueue();
    expect(posted).toHaveLength(0);

    // A different account signs in on this device: still nothing of A's is sent.
    await signInOnline(B);
    await queue.drainQueue();
    expect(posted).toHaveLength(0);

    await signInOnline(A);
    await queue.drainQueue();
    expect(posted).toEqual([{ url: "/api/inspections/job-1/moisture", key: id }]);
    await queue.drainQueue();
    expect(posted).toHaveLength(1);
    expect(await queue.countQueuedForOwner(A, "job-1")).toBe(0);
  });
});
