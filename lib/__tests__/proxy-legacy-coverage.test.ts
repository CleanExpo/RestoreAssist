/**
 * The proxy gates (setup wizard, login, paywall, rate limit) must keep running
 * on exactly the paths the old matcher listed. The matcher now also carries a
 * catch-all for markdown negotiation, and isLegacyProxyPath() decides which
 * paths still reach the gates. That function is a second copy of the old
 * matcher, and a hand-written copy drifts (a bare /api was dropped once).
 *
 * So this test never trusts the copy. It reads the legacy entries out of the
 * real exported config.matcher, asks Next's own matcher (the code that decides
 * at runtime) about every probe path, and requires isLegacyProxyPath() to give
 * the same answer in both directions.
 */

import { getMiddlewareMatchers } from "next/dist/build/analysis/get-page-static-info";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next-auth/jwt", () => ({ getToken: vi.fn() }));
vi.mock("@/lib/rate-limiter", () => ({
  applyRateLimit: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/lib/trial-handling", () => ({
  getTrialStatus: vi.fn().mockResolvedValue({ showHardWall: false }),
}));

import { config, isLegacyProxyPath } from "../../proxy";

const matchers = config.matcher as string[];
/** The one regular-expression entry is the markdown catch-all; the rest are the legacy entries. */
const CATCH_ALL = matchers.filter((m) => m.startsWith("/(("));
const LEGACY = matchers.filter((m) => !m.startsWith("/(("));

function nextRunsProxyForLegacyEntries(url: string): boolean {
  return unstable_doesMiddlewareMatch({ config: { matcher: LEGACY }, url });
}

const EXTRA_ROOTS = [
  "/offline",
  "/pricing",
  "/faq",
  "/login",
  "/portal",
  "/capture",
  "/invoices",
  "/billing",
  "/start",
  "/trial",
  "/mcp",
  "/signup-help",
  "/apiary",
  "/dashboards",
];

/** Every form in which Next 16 routes a page to the proxy, pinned to Next's own code below. */
const PAGE_FORMS = [
  (page: string) => `${page}.json`,
  (page: string) => `${page}.rsc`,
  (page: string) => `${page}.segments/_tree.segment.rsc`,
  (page: string) => `${page}.segments/a/__PAGE__.segment.rsc`,
  (page: string) => `/_next/data/build${page}.json`,
  (page: string) => `/_next/data/build${page}.rsc`,
  (page: string) => `/_next/data/build${page}`,
];

function probes(): string[] {
  const roots = new Set<string>(EXTRA_ROOTS);
  for (const entry of LEGACY) {
    roots.add(entry.replace(/\/:path\*$/, "") || "/");
  }
  const out = new Set<string>();
  for (const root of roots) {
    out.add(root);
    const base = root === "/" ? "" : root;
    out.add(`${base}/x`);
    out.add(`${base}/x/y`);
    // Next also runs the proxy for the data forms of a matched page.
    for (const form of PAGE_FORMS) {
      out.add(form(root === "/" ? "/index" : root));
      out.add(form(`${base}/x`));
    }
  }
  out.add("/index");
  out.add("/index.json");
  return [...out].sort();
}

describe("proxy legacy gate coverage", () => {
  it("reads one catch-all entry and the legacy entries from the real config", () => {
    expect(CATCH_ALL).toHaveLength(1);
    expect(LEGACY.length).toBeGreaterThan(10);
    expect(LEGACY).toEqual(expect.arrayContaining(["/dashboard", "/api/:path*", "/invite/:path*"]));
  });

  // If this fails after a Next upgrade, Next routes pages to the proxy in a new
  // form. Teach matcherPagePath() and PAGE_FORMS the form, then update the line.
  it("knows every page form Next routes to the proxy", () => {
    const [{ regexp }] = getMiddlewareMatchers("/probe", {} as never);
    expect(regexp).toBe(
      String.raw`^(?:\/(_next\/data\/[^/]{1,}))?\/probe(\.json|\.rsc|\.segments\/.+\.segment\.rsc)?[\/#\?]?$`,
    );
  });

  it("Next's own matcher agrees with isLegacyProxyPath for every probe path", () => {
    const disagreements = probes().filter(
      (url) => isLegacyProxyPath(url) !== nextRunsProxyForLegacyEntries(url),
    );
    expect(disagreements).toEqual([]);
  });

  // The service worker precaches /offline signed out, so the proxy must stay
  // off it. A path that only starts with the same letters is an ordinary page.
  it("keeps the proxy off /offline and on a path that only shares its prefix", () => {
    const runs = (url: string) => unstable_doesMiddlewareMatch({ config, url });
    expect(runs("/offline")).toBe(false);
    expect(runs("/offline/x")).toBe(false);
    for (const url of ["/offline-no-such-page", "/offlinex", "/no-such-page", "/pricing"]) {
      expect(runs(url), url).toBe(true);
    }
    expect(runs("/icon-192.png")).toBe(false);
    expect(runs("/_next/static/chunk")).toBe(false);
  });

  it("the probe set finds both kinds of path, so the comparison is not vacuous", () => {
    const all = probes();
    expect(all.filter((p) => nextRunsProxyForLegacyEntries(p)).length).toBeGreaterThan(15);
    expect(all.filter((p) => !nextRunsProxyForLegacyEntries(p)).length).toBeGreaterThan(10);
    // The bare roots the old matcher covered through :path*.
    expect(nextRunsProxyForLegacyEntries("/api")).toBe(true);
    expect(isLegacyProxyPath("/api")).toBe(true);
  });
});
