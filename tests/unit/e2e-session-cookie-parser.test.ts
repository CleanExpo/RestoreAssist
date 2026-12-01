/**
 * RA-8755: one parser reads the session cookie for every E2E spec.
 *
 * Codex's discovery sweep found three hand-written regexes that matched a cookie
 * whose name merely ENDS in `next-auth.session-token` (`bogus-next-auth.session-token=x`
 * was read as a session). The same defect was found in e2e/security.spec.ts on
 * 07/09/2026. The fix is one owner, e2e/helpers/session-cookie.ts, and the scan
 * below fails if a spec writes its own session-cookie regex again.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  isSessionCookieName,
  parseSessionCookie,
  sessionCookieHeaderFromSetCookie,
} from "../../e2e/helpers/session-cookie";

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

describe("one session-cookie parser for the E2E suite", () => {
  const e2eRoot = path.resolve(__dirname, "../../e2e");
  const owner = path.join(e2eRoot, "helpers/session-cookie.ts");

  function files(dir: string): string[] {
    return readdirSync(dir).flatMap((entry) => {
      const full = path.join(dir, entry);
      if (statSync(full).isDirectory()) return entry === "node_modules" ? [] : files(full);
      return /\.ts$/.test(entry) ? [full] : [];
    });
  }

  // The cookie name written out in source: plain, regex-escaped, an unescaped regex
  // dot, a character class or a string split with `+`. Only the owner may write it;
  // every other file imports the owner's constants and parser.
  //
  // NAMED LIMIT (repeated-finding rule 4, RA-8755): a text scan cannot see a name
  // assembled at run time (`"next-auth.".concat(...)`, String.fromCharCode, and so
  // on); Codex showed one in review round 2. This guard does not claim to catch
  // those. It catches the written-out spellings, which is every form a hand parser
  // in this repository has actually taken (security.spec.ts 07/09/2026, and the
  // four E2E copies this change removed). Review is the control for the rest.
  const cookieName = /auth\W{0,8}session\W{0,8}token/i;

  it("no E2E file outside the owner writes out the session cookie name", () => {
    const offenders = files(e2eRoot)
      .filter((f) => f !== owner)
      .filter((f) => cookieName.test(readFileSync(f, "utf8")))
      .map((f) => path.relative(e2eRoot, f));
    expect(offenders).toEqual([]);
  });

  it("control: the scan catches every spelling a hand parser has used", () => {
    for (const planted of [
      'const m = h.match(/next-auth.session-token=([^;]+)/);',
      'const m = h.match(/^((?:__Secure-)?next-auth\\.session-token=[^;]+)/);',
      'await ctx.addCookies([{ name: "next-auth.session-token", value }]);',
      'const name = "next-auth." + "session-token";',
      "const re = /next-auth[.]session-token/;",
    ]) {
      expect(cookieName.test(planted), planted).toBe(true);
    }
    expect(cookieName.test(" * the session token could be hidden")).toBe(false);
  });
});
