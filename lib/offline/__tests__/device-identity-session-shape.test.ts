/**
 * RA-8859 — the offline copy's online check skips its 401 only for the exact
 * replies next-auth gives when it names no user. One of them is shaped in
 * lib/auth: what the real session callback returns once a session is revoked or
 * past its lifetime. If that shape changes, this fails.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { installFakeIndexedDB } from "@/lib/__tests__/helpers/fake-indexeddb";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@next-auth/prisma-adapter", () => ({ PrismaAdapter: () => ({}) }));

import { authOptions } from "@/lib/auth";

const now = () => Math.floor(Date.now() / 1000);
let uninstall: (() => void) | undefined;

afterEach(() => {
  uninstall?.();
  vi.unstubAllGlobals();
});

describe("RA-8859: the session reply for a session that has ended", () => {
  it.each([
    ["past its lifetime", () => ({ sub: "user-a", customExp: now() - 60 })],
    ["revoked", () => ({ sub: "user-a", customExp: now() + 3600, revoked: true })],
  ])("is read as nobody signed in when the session is %s", async (_name, token) => {
    const session = { user: { name: "A", email: "a@example.test" }, expires: "2099-01-01T00:00:00.000Z" };
    const body = await authOptions.callbacks!.session!({ session, token: token() } as never);
    const asked: string[] = [];
    uninstall = installFakeIndexedDB();
    vi.stubGlobal("navigator", { onLine: true });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      asked.push(url);
      return new Response(JSON.stringify(body), { status: 200 });
    }));
    const { confirmDeviceIdentityOnline } = await import("@/lib/offline/device-identity");
    await confirmDeviceIdentityOnline();
    expect(asked).toEqual(["/api/auth/session"]);
  });
});
