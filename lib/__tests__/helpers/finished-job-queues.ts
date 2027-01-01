import { expect, vi } from "vitest";
import {
  FINISHED_JOB_CODE,
  FINISHED_JOB_STATUS,
} from "@/lib/inspections/finished-job";
import { installFakeIndexedDB } from "./fake-indexeddb";

export const ownerA = {
  userId: "user-a",
  organizationId: "org-a",
  workspaceId: "ws-a",
  workspaceOwnerId: "user-a",
};

export const ownerB = {
  userId: "user-b",
  organizationId: "org-b",
  workspaceId: "ws-b",
  workspaceOwnerId: "user-b",
};

/** The same person as ownerA in a different workspace. */
export const ownerAElsewhere = { ...ownerA, workspaceId: "ws-other" };

export const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

export const finishedJob = () =>
  json(
    { error: { code: FINISHED_JOB_CODE, message: "This job is finished." } },
    FINISHED_JOB_STATUS,
  );

/** The same status for another reason, as proxy.ts sends in customer preview. */
export const otherLocked = () =>
  json(
    { error: { code: "FEATURE_UNAVAILABLE", message: "Preview" } },
    FINISHED_JOB_STATUS,
  );

export type Reply = (
  url: string,
  init?: RequestInit,
) => Response | Promise<Response>;

/** Real queues, real account boundary, in-memory IndexedDB, scripted server. */
export async function bootQueues(reply: Reply) {
  vi.resetModules();
  const uninstall = installFakeIndexedDB();
  let signedIn = ownerA;
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) =>
    url === "/api/auth/offline-context"
      ? json({ owner: signedIn, serverTime: Date.now() })
      : reply(url, init),
  );
  vi.stubGlobal("fetch", fetchMock);
  Object.defineProperty(navigator, "onLine", {
    configurable: true,
    value: true,
  });
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: {
      request: vi.fn(async (_n: unknown, _o: unknown, work: () => unknown) =>
        work(),
      ),
    },
  });
  const boundary = await import("@/lib/offline/account-boundary");
  boundary.setOfflineSession(ownerA.userId);
  expect(await boundary.refreshOfflineOwner()).toEqual(ownerA);
  const readings = await import("@/lib/nir-sync-queue");
  const photos = await import("@/lib/evidence-upload-queue");
  const posts = (part: string) =>
    fetchMock.mock.calls.filter(
      ([url, init]) => String(url).includes(part) && init?.method === "POST",
    );
  /** Look-ups of what the job already holds. A test about one must see it run. */
  const lookups = (job: string) =>
    fetchMock.mock.calls.filter(
      ([url, init]) =>
        String(url).startsWith(`/api/inspections/${job}/`) &&
        (init?.method ?? "GET") === "GET",
    );
  /** Sign out, then sign in on the same device, as the login screen does. */
  const signInAs = async (owner: typeof ownerA) => {
    boundary.endOfflineSession();
    signedIn = owner;
    boundary.setOfflineSession(owner.userId);
    expect(await boundary.refreshOfflineOwner()).toEqual(owner);
  };
  /** The same person, moved to another workspace: no sign-out in between. */
  const moveTo = async (owner: typeof ownerA) => {
    signedIn = owner;
    expect(await boundary.refreshOfflineOwner()).toEqual(owner);
  };
  return { uninstall, fetchMock, boundary, readings, photos, posts, lookups, signInAs, moveTo };
}

export const keyOf = (call: unknown[]) =>
  new Headers((call[1] as RequestInit).headers).get("Idempotency-Key");
