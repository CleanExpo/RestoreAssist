/**
 * RA-8755: one parser reads the session cookie for every E2E spec.
 *
 * Codex's discovery sweep found three hand-written regexes that matched a cookie
 * whose name merely ENDS in `next-auth.session-token` (`bogus-next-auth.session-token=x`
 * was read as a session). The same defect was found in e2e/security.spec.ts on
 * 07/09/2026. The fix is one owner, e2e/helpers/session-cookie.ts, whose parser
 * these tests pin down. No source scan polices the other specs: a text scan cannot
 * see a name assembled at run time, so that is a named limit (repeated-finding
 * rule 4) and review is the control for it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  isSessionCookieName,
  parseSessionCookie,
  productionSessionCookie,
  sessionCookieHeaderFromSetCookie,
} from "../../e2e/helpers/session-cookie";

describe("productionSessionCookie", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("carries the name and Secure flag the app's owner picks in a production build", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.resetModules();
    const owner = await import("@/lib/auth/session-cookie");
    const cookie = productionSessionCookie("http://127.0.0.1:3100", "token");
    expect(cookie.name).toBe(owner.sessionCookieName());
    expect(cookie.secure).toBe(owner.sessionCookieSecure());
    expect(cookie.secure).toBe(true);
  });

  it("is scoped by domain and path, never by url", () => {
    const cookie = productionSessionCookie("http://127.0.0.1:3100", "token");
    expect(cookie).toMatchObject({ value: "token", domain: "127.0.0.1", path: "/", httpOnly: true });
    expect(cookie).not.toHaveProperty("url");
  });
});

describe("parseSessionCookie", () => {
  it("reads the production cookie", () => {
    expect(parseSessionCookie("__Secure-next-auth.session-token=abc; Path=/; HttpOnly; Secure")).toEqual({
      name: "__Secure-next-auth.session-token",
      value: "abc",
    });
  });

  it("reads the development cookie", () => {
    expect(parseSessionCookie("next-auth.session-token=abc; Path=/; HttpOnly")).toEqual({
      name: "next-auth.session-token",
      value: "abc",
    });
  });

  it("refuses a cookie whose name only ends in the session name", () => {
    expect(parseSessionCookie("bogus-next-auth.session-token=abc; Path=/")).toBeUndefined();
    expect(parseSessionCookie("x__Secure-next-auth.session-token=abc; Path=/")).toBeUndefined();
    expect(sessionCookieHeaderFromSetCookie("bogus-next-auth.session-token=abc; Path=/")).toBeUndefined();
  });

  it("finds the session cookie among several Set-Cookie lines", () => {
    const header = [
      "next-auth.csrf-token=zzz; Path=/",
      "bogus-next-auth.session-token=wrong; Path=/",
      "__Secure-next-auth.session-token=right; Path=/; Secure",
    ].join("\n");
    expect(parseSessionCookie(header)).toEqual({ name: "__Secure-next-auth.session-token", value: "right" });
  });

  it("refuses an empty value and a missing header", () => {
    expect(parseSessionCookie("next-auth.session-token=; Path=/")).toBeUndefined();
    expect(parseSessionCookie(undefined)).toBeUndefined();
  });

  it("names only the two exact session cookie names", () => {
    expect(isSessionCookieName("next-auth.session-token")).toBe(true);
    expect(isSessionCookieName("__Secure-next-auth.session-token")).toBe(true);
    expect(isSessionCookieName("next-auth.session-token.0")).toBe(false);
    expect(isSessionCookieName("fake-next-auth.session-token")).toBe(false);
  });
});
