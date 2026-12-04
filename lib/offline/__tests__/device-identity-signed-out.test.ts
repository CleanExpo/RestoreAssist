// @vitest-environment jsdom
/**
 * RA-8859 — a signed-out public page never became idle and logged an error.
 *
 * confirmDeviceIdentityOnline asked /api/auth/offline-context on every
 * signed-out page. Its 401 is a console error, and the reply was left unread, so
 * the request stayed open.
 *
 * Two promises, each exit of that function:
 *   1. with nothing stored and nobody signed in, the 401 is never asked for;
 *      whenever there is, or may be, a stored copy, it is asked exactly as before;
 *   2. a reply that was asked for is always read.
 * "Reply read" is asserted as Response.bodyUsed. That the browser then goes idle
 * is shown by the visual check against a production build, not here.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installFakeIndexedDB } from "@/lib/__tests__/helpers/fake-indexeddb";

const A = { userId: "user-a", organizationId: "org-a", workspaceId: "ws-a", workspaceOwnerId: "user-a" };
const B = { userId: "user-b", organizationId: "org-b", workspaceId: "ws-b", workspaceOwnerId: "user-b" };
const SPEC = { db: "ra-offline-identity", version: 1, store: "identity", keyPath: "key" };
const SESSION = "/api/auth/session";
const CONTEXT = "/api/auth/offline-context";

type Identity = typeof import("@/lib/offline/device-identity");
type Boundary = typeof import("@/lib/offline/account-boundary");
let identity: Identity;
let boundary: Boundary;
let uninstall: () => void;
let sessionReply: () => Response | Promise<Response>;
let contextReply: () => Response | Promise<Response>;
let replies: Array<{ url: string; response: Response }>;
let asked: string[];

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const signedOutSession = () => json({});
const liveSession = () => json({ user: { id: A.userId }, expires: "2099-01-01T00:00:00.000Z" });
const refused = () => json({ owner: null }, 401);
const named = (owner: typeof A) => () => json({ owner });

const calls = (url: string) => asked.filter((entry) => entry === url).length;
const unread = () => replies.filter((entry) => !entry.response.bodyUsed).map((entry) => entry.url);
const settle = () => new Promise((r) => setTimeout(r, 0));

async function storedRow(): Promise<{ owner: typeof A } | undefined> {
  const { storeOperation } = await import("@/lib/offline/idb-store");
  return storeOperation(SPEC, "readonly", (store) => store.get("device")) as Promise<{ owner: typeof A } | undefined>;
}

/** A reply that is only delivered when the test says so. */
function held(build: () => Response) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  return { reply: async () => { await gate; return build(); }, release: () => release() };
}

beforeEach(async () => {
  vi.resetModules();
  uninstall = installFakeIndexedDB();
  asked = [];
  replies = [];
  sessionReply = signedOutSession;
  contextReply = refused;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    asked.push(url);
    if (url !== SESSION && url !== CONTEXT) throw new Error(`unexpected request ${url}`);
    const response = await (url === SESSION ? sessionReply() : contextReply());
    replies.push({ url, response });
    return response;
  }));
  Object.defineProperty(navigator, "onLine", { configurable: true, value: true });
  identity = await import("@/lib/offline/device-identity");
  boundary = await import("@/lib/offline/account-boundary");
});

afterEach(() => {
  uninstall();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("RA-8859: nothing stored", () => {
  it("does not ask for the 401 when next-auth says nobody is signed in", async () => {
    await identity.confirmDeviceIdentityOnline();
    expect(calls(CONTEXT)).toBe(0);
    expect(calls(SESSION)).toBe(1);
    expect(unread()).toEqual([]);
    expect(await storedRow()).toBeUndefined();
  });

  it("treats a session with no user (revoked or past its lifetime) the same way", async () => {
    sessionReply = () => json({ expires: "2099-01-01T00:00:00.000Z" });
    await identity.confirmDeviceIdentityOnline();
    expect(calls(CONTEXT)).toBe(0);
  });

  it("still writes the copy when next-auth names a user (the offline page with a live session)", async () => {
    sessionReply = liveSession;
    contextReply = named(A);
    await identity.confirmDeviceIdentityOnline();
    expect(calls(CONTEXT)).toBe(1);
    expect((await storedRow())?.owner).toEqual(A);
    expect(unread()).toEqual([]);
  });

  it.each([
    ["a server error", () => json({}, 503)],
    ["a page that is not JSON", () => new Response("<html></html>", { status: 200 })],
    ["JSON that is not an object", () => json(null)],
    ["a list", () => json([])],
    ["a user that is false", () => json({ user: false })],
    ["a user that is null", () => json({ user: null })],
    ["an object next-auth does not send", () => json({ error: "unavailable" })],
    ["an expiry that is not a time", () => json({ expires: false })],
    ["a success other than 200", () => json({}, 201)],
  ])("asks as before when the session check answers with %s", async (_name, reply) => {
    sessionReply = reply;
    await identity.confirmDeviceIdentityOnline();
    expect(calls(CONTEXT)).toBe(1);
    expect(unread()).toEqual([]);
  });

  it("stores nothing and does not throw when the session check cannot be reached", async () => {
    sessionReply = () => { throw new TypeError("Failed to fetch"); };
    contextReply = named(A);
    await expect(identity.confirmDeviceIdentityOnline()).resolves.toBeUndefined();
    expect(await storedRow()).toBeUndefined();
  });

  it("still discards an older answer that is in flight when it finds nobody signed in", async () => {
    const slow = held(() => json({ owner: A }));
    sessionReply = liveSession;
    contextReply = slow.reply;
    const older = identity.confirmDeviceIdentityOnline();
    await vi.waitFor(() => expect(calls(CONTEXT)).toBe(1));
    // The session ends; a second check (the provider's) finds an empty store.
    sessionReply = signedOutSession;
    contextReply = refused;
    await identity.confirmDeviceIdentityOnline();
    slow.release();
    await older;
    await settle();
    expect(await storedRow()).toBeUndefined();
    expect(unread()).toEqual([]);
  });

  it("does not delete a later account's copy when a sign-out came while the session check was open", async () => {
    const slow = held(signedOutSession);
    sessionReply = slow.reply;
    const older = identity.confirmDeviceIdentityOnline();
    await vi.waitFor(() => expect(calls(SESSION)).toBe(1));
    boundary.endOfflineSession();
    await identity.rememberDeviceIdentity(B);
    slow.release();
    await older;
    expect((await storedRow())?.owner).toEqual(B);
    expect(calls(CONTEXT)).toBe(0);
  });
});

describe("RA-8859: a stored copy, or one that may be there, is checked as before", () => {
  it("is removed on a 401 without a session check first, and the reply is read", async () => {
    await identity.rememberDeviceIdentity(A);
    await identity.confirmDeviceIdentityOnline();
    expect(asked).toEqual([CONTEXT]);
    expect(await storedRow()).toBeUndefined();
    expect(unread()).toEqual([]);
  });

  it("is removed on a 401 without waiting for the reply to finish arriving", async () => {
    await identity.rememberDeviceIdentity(A);
    contextReply = () => new Response(new ReadableStream({ start() {} }), { status: 401 });
    await identity.confirmDeviceIdentityOnline();
    expect(await storedRow()).toBeUndefined();
    expect(unread()).toEqual([]);
  });

  it("is kept on a server error, and the reply is read", async () => {
    await identity.rememberDeviceIdentity(A);
    contextReply = () => json({ owner: null }, 503);
    await identity.confirmDeviceIdentityOnline();
    expect((await storedRow())?.owner).toEqual(A);
    expect(unread()).toEqual([]);
  });

  it("is not restored by an answer that a sign-out overtook, and that reply is read", async () => {
    await identity.rememberDeviceIdentity(A);
    const slow = held(() => json({ owner: A }));
    contextReply = slow.reply;
    const pending = identity.confirmDeviceIdentityOnline();
    await vi.waitFor(() => expect(calls(CONTEXT)).toBe(1));
    boundary.endOfflineSession();
    slow.release();
    await pending;
    await settle();
    expect(await storedRow()).toBeUndefined();
    expect(unread()).toEqual([]);
  });

  it("is kept when a successful reply cannot be understood", async () => {
    await identity.rememberDeviceIdentity(A);
    contextReply = () => new Response("<html></html>", { status: 200 });
    await identity.confirmDeviceIdentityOnline();
    expect((await storedRow())?.owner).toEqual(A);
  });

  it("is not restored when a sign-out comes between the reply and its body", async () => {
    await identity.rememberDeviceIdentity(A);
    let body!: ReadableStreamDefaultController<Uint8Array>;
    contextReply = () => new Response(new ReadableStream<Uint8Array>({ start(c) { body = c; } }), { status: 200 });
    const pending = identity.confirmDeviceIdentityOnline();
    await vi.waitFor(() => expect(calls(CONTEXT)).toBe(1));
    await settle();
    boundary.endOfflineSession();
    body.enqueue(new TextEncoder().encode(JSON.stringify({ owner: A })));
    body.close();
    await pending;
    await settle();
    expect(await storedRow()).toBeUndefined();
  });

  it("is seen when its write was asked for just before the check", async () => {
    const write = identity.rememberDeviceIdentity(A);
    await identity.confirmDeviceIdentityOnline();
    await write;
    expect(asked).toEqual([CONTEXT]);
    expect(await storedRow()).toBeUndefined();
  });

  it("is asked about even when it has expired, so a live session renews it", async () => {
    await identity.rememberDeviceIdentity(A, Date.now() - identity.DEVICE_IDENTITY_TTL_MS - 1000);
    contextReply = named(A);
    await identity.confirmDeviceIdentityOnline();
    expect(asked).toEqual([CONTEXT]);
    expect((await storedRow())?.owner).toEqual(A);
  });

  it("is asked about when the store cannot be read: a failed read is not an empty one", async () => {
    await identity.rememberDeviceIdentity(A);
    vi.spyOn(globalThis.indexedDB, "open").mockImplementationOnce(() => { throw new Error("storage unavailable"); });
    await identity.confirmDeviceIdentityOnline();
    expect(asked).toEqual([CONTEXT]);
    expect(await storedRow()).toBeUndefined();
  });
});

describe("RA-8859: exits that ask nothing", () => {
  it("asks nothing and keeps the copy while the device is offline", async () => {
    await identity.rememberDeviceIdentity(A);
    Object.defineProperty(navigator, "onLine", { configurable: true, value: false });
    await identity.confirmDeviceIdentityOnline();
    expect(asked).toEqual([]);
    expect((await storedRow())?.owner).toEqual(A);
  });

  it("asks nothing in a browser with no device storage", async () => {
    vi.stubGlobal("indexedDB", undefined);
    await identity.confirmDeviceIdentityOnline();
    expect(asked).toEqual([]);
  });

  it("asks nothing when a sign-out came while the store was being read", async () => {
    await identity.rememberDeviceIdentity(A);
    const pending = identity.confirmDeviceIdentityOnline();
    boundary.endOfflineSession();
    await pending;
    expect(asked).toEqual([]);
    expect(await storedRow()).toBeUndefined();
  });
});
