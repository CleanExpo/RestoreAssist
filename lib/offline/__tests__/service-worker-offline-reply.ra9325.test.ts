// @vitest-environment jsdom
/**
 * RA-9325: with the service worker running, no signal arrives as a 503 from our
 * own worker, not as a failed request. A phone that still reports itself online
 * (one bar, or Wi-Fi with no internet) then lost the right to save until reload.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installFakeIndexedDB } from "@/lib/__tests__/helpers/fake-indexeddb";

const A = { userId: "user-a", organizationId: "org-a", workspaceId: "ws-a", workspaceOwnerId: "user-a" };
const B = { ...A, userId: "user-b" };
let uninstall: () => void;
let reply: () => Response;
let boundary: typeof import("@/lib/offline/account-boundary");

const workerReply = () =>
  new Response(JSON.stringify({ error: "offline" }), { status: 503, headers: { "X-NIR-Offline": "true" } });

beforeEach(async () => {
  vi.resetModules();
  uninstall = installFakeIndexedDB();
  reply = () => new Response(JSON.stringify({ owner: A }));
  vi.stubGlobal("fetch", vi.fn(async () => reply()));
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
  boundary = await import("@/lib/offline/account-boundary");
  boundary.setOfflineSession(A.userId);
  await boundary.refreshOfflineOwner();
});
afterEach(() => {
  uninstall();
  vi.unstubAllGlobals();
});

it("keeps the verified account able to save when the worker answers for a dead network", async () => {
  reply = workerReply;
  expect(await boundary.refreshOfflineOwner()).toBeNull();
  expect(boundary.requireOfflineOwner()).toEqual(A);
});

it("sends nothing on that reply", async () => {
  reply = workerReply;
  expect(await boundary.offlineReplayOptions(A)).toBeNull();
});

it.each([
  ["the server says nobody is signed in", () => new Response(JSON.stringify({ owner: null }), { status: 401 })],
  ["the server names someone else", () => new Response(JSON.stringify({ owner: B }))],
])("still stops saving when %s", async (_name, answer) => {
  reply = answer;
  await boundary.refreshOfflineOwner();
  expect(boundary.getOfflineOwner()).toBeNull();
});
