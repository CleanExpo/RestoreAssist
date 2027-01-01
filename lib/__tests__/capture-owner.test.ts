// @vitest-environment jsdom
/** RA-7968 - a capture is only ever sent or stored as the account that made it. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { installFakeIndexedDB } from "./helpers/fake-indexeddb";
import { OFFLINE_OWNER_HEADER, type OfflineOwner } from "../offline/ownership";

const owner = (userId: string, workspaceId = `ws-${userId}`): OfflineOwner => ({
  userId,
  organizationId: `org-${userId}`,
  workspaceId,
  workspaceOwnerId: "boss",
});
const A = owner("a");
const A_ELSEWHERE = owner("a", "ws-other");
const B = owner("b");

let uninstall: () => void;
let boundary: typeof import("../offline/account-boundary");
let serverOwner: OfflineOwner | null | "down";
let reply: () => Response;
const fetchMock = vi.fn();
const sent = () => fetchMock.mock.calls.filter(([url]) => url !== "/api/auth/offline-context");
const namedOwner = (call: unknown[]) => {
  const raw = new Headers((call[1] as RequestInit | undefined)?.headers).get(OFFLINE_OWNER_HEADER);
  return raw === null ? null : JSON.parse(decodeURIComponent(raw));
};

beforeEach(async () => {
  vi.resetModules();
  uninstall = installFakeIndexedDB();
  serverOwner = A;
  reply = () => new Response("{}", { status: 201 });
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string) =>
    url === "/api/auth/offline-context"
      ? serverOwner === "down"
        ? new Response("{}", { status: 500 })
        : new Response(JSON.stringify({ owner: serverOwner }), { status: serverOwner ? 200 : 401 })
      : reply(),
  );
  vi.stubGlobal("fetch", fetchMock);
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
  boundary = await import("../offline/account-boundary");
});
afterEach(() => {
  uninstall();
  vi.unstubAllGlobals();
});

async function verify(as: OfflineOwner | "down", session = "a") {
  serverOwner = as;
  boundary.setOfflineSession(session);
  await boundary.refreshOfflineOwner();
}

describe("RA-7968 which changes end a sign-in", () => {
  it.each<[string, boolean, () => Promise<void>]>([
    ["the same account is checked again", true, () => verify(A)],
    ["the check fails", true, () => verify("down")],
    ["the page drops the account and the same one comes back", true, async () => {
      boundary.clearOfflineContext(false);
      await verify(A);
    }],
    ["the same person is moved to another workspace", false, () => verify(A_ELSEWHERE)],
    ["the page drops the account and it comes back in another workspace", false, async () => {
      boundary.clearOfflineContext(false);
      await verify(A_ELSEWHERE);
    }],
    ["another person signs in", false, () => verify(B, "b")],
    ["another person signs in and the check fails", false, () => verify("down", "b")],
    ["the person signs out", false, async () => boundary.endOfflineSession()],
  ])("when %s, sending as the capturer stays allowed: %s", async (_name, allowed, change) => {
    await verify(A);
    const capture = boundary.beginCapture();
    await change();
    expect(boundary.isSameSignIn(capture)).toBe(allowed);
    const send = boundary.sendAs(capture)("/api/x", { method: "POST" });
    if (allowed) await expect(send).resolves.toMatchObject({ status: 201 });
    else await expect(send).rejects.toBeInstanceOf(boundary.CaptureAccountChangedError);
    expect(sent()).toHaveLength(allowed ? 1 : 0);
  });

  it("the next person's own capture is theirs, even if it began before their account was checked", async () => {
    await verify(A);
    boundary.setOfflineSession("b");
    const capture = boundary.beginCapture();
    await verify(B, "b");
    expect(boundary.isSameSignIn(capture)).toBe(true);
    expect(boundary.ownerForCapture(capture)).toEqual(B);
  });

  it("stores a capture under the workspace it was made in", async () => {
    await verify(A);
    const capture = boundary.beginCapture();
    await verify(A_ELSEWHERE);
    expect(boundary.ownerForCapture(capture)).toEqual(A);
  });
});

describe("RA-7968 sending as the capturer", () => {
  it("names the capturer to the server and keeps the caller's own headers", async () => {
    await verify(A);
    await boundary.sendAs(boundary.beginCapture())("/api/x", {
      method: "POST",
      headers: { "Idempotency-Key": "key-1" },
    });
    expect(namedOwner(sent()[0])).toEqual(A);
    expect(new Headers(sent()[0][1].headers).get("Idempotency-Key")).toBe("key-1");
  });

  it("sends as today when no account had been checked", async () => {
    await boundary.sendAs(boundary.beginCapture())("/api/x", { method: "POST" });
    expect(namedOwner(sent()[0])).toBeNull();
  });

  const paused = (status: number, code: string) =>
    new Response(JSON.stringify({ error: { code, message: "no" } }), {
      status,
      headers: { "x-restoreassist-offline-paused": "1" },
    });

  it.each([401, 409, 503])("a %s because the account is not the capturer's is an account change", async (status) => {
    await verify(A);
    reply = () => paused(status, "OFFLINE_CONTEXT_CHANGED");
    await expect(boundary.sendAs(boundary.beginCapture())("/api/x")).rejects.toBeInstanceOf(
      boundary.CaptureAccountChangedError,
    );
  });

  it.each([
    [423, "FEATURE_UNAVAILABLE"],
    [402, "PAYMENT_REQUIRED"],
  ])("a %s for another reason goes back to the screen unread", async (status, code) => {
    await verify(A);
    reply = () => paused(status, code);
    const response = await boundary.sendAs(boundary.beginCapture())("/api/x");
    expect(response.status).toBe(status);
    expect((await response.json()).error.code).toBe(code);
  });
});

describe("RA-7968 whose entry is on the screen", () => {
  it("is fixed at the first edit, not at Save, and starts again after the form is cleared", async () => {
    const { useCaptureOwner } = await import("../offline/use-capture-owner");
    await verify(A);
    const hook = renderHook(({ dirty }) => useCaptureOwner(dirty), { initialProps: { dirty: false } });
    hook.rerender({ dirty: true });
    await act(() => verify(B, "b"));
    hook.rerender({ dirty: true });
    expect(hook.result.current.captureOwner().owner).toEqual(A);
    expect(hook.result.current.someoneElses).toBe(true);
    hook.rerender({ dirty: false });
    hook.rerender({ dirty: true });
    expect(hook.result.current.captureOwner().owner).toEqual(B);
    expect(hook.result.current.someoneElses).toBe(false);
  });
});
