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
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) =>
    url === "/api/auth/offline-context"
      ? json({ owner: ownerA })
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
  return { uninstall, fetchMock, boundary, readings, photos, posts };
}

export const keyOf = (call: unknown[]) =>
  new Headers((call[1] as RequestInit).headers).get("Idempotency-Key");
