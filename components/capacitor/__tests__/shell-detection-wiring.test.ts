import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { runInNewContext } from "node:vm";

import {
  IOS_SHELL_LAUNCH_GUARD,
  IOS_SHELL_UA_TOKEN,
  isIosShellUserAgent,
} from "@/lib/capacitor";

/**
 * The App Review 3.1.1 gate depends on a FOUR-LINK chain, and every link lives
 * in a different file. The component tests all supply their own provider, so
 * they stay green even if the layout stops passing the verdict — an
 * independent reviewer proved exactly that. These tests bind the links.
 *
 * If one of these fails, the billing UI is painted in the iOS shell again.
 * Fix the wiring; do not relax the assertion.
 */
const repoRoot = process.cwd();
const read = (p: string) => readFileSync(join(repoRoot, p), "utf8");

describe("iOS shell detection — cross-file wiring", () => {
  it("link 1: capacitor.config.ts appends the exact token lib/capacitor.ts matches", () => {
    const config = read("capacitor.config.ts");
    const appended = /appendUserAgent:\s*"([^"]+)"/u.exec(config)?.[1];

    expect(appended).toBe(IOS_SHELL_UA_TOKEN);
  });

  // Every segment that can render a BillingGate must resolve the platform on
  // the server. The read is deliberately NOT in the root layout — that opts
  // every route out of static rendering (measured 68 static -> 7).
  // /login and /signup hide the web sign-up in the shell on the same verdict.
  const GATED_SEGMENT_LAYOUTS = [
    "app/dashboard/layout.tsx",
    "app/pricing/layout.tsx",
    "app/compliance/layout.tsx",
    "app/login/layout.tsx",
    "app/signup/layout.tsx",
    // RA-8271: the setup wizard's Field Add-Ons step renders the add-on deck.
    "app/setup/layout.tsx",
  ];

  it.each(["app/login/page.tsx", "app/signup/SignupForm.tsx"])(
    "link 4: %s prefers the server verdict over its client read",
    (file) => {
      expect(read(file)).toMatch(/useServerIosShell\(\)\s*===\s*true\s*\|\|/u);
    },
  );

  it.each(GATED_SEGMENT_LAYOUTS)(
    "link 2: %s computes the verdict from the request user-agent",
    (file) => {
      const layout = read(file);

      expect(layout).toContain("isIosShellUserAgent");
      expect(layout).toMatch(/headers\(\)/u);
      expect(layout).toMatch(/user-agent/iu);
    },
  );

  it("the root layout does NOT call headers() — that would kill static rendering", () => {
    const root = read("app/layout.tsx");
    // Comments mentioning headers() are fine; an actual call is not.
    expect(root).not.toMatch(/\bawait\s+headers\(\)/u);
  });

  it.each(GATED_SEGMENT_LAYOUTS)(
    "link 3: %s passes the COMPUTED verdict, not a literal",
    (file) => {
      const layout = read(file);

      // An earlier version of this test matched `isIosShell={` and therefore
      // passed against a hardcoded `isIosShell={false}` — a silent fail-open.
      // Bind the prop to the variable derived from the request instead.
      const passed = /<ShellPlatformProvider\s+isIosShell=\{([^}]+)\}/u.exec(
        layout,
      )?.[1];

      expect(passed).toBeDefined();
      expect(passed?.trim()).toBe("isIosShell");
      expect(layout).toMatch(/const\s+isIosShell\s*=\s*isIosShellUserAgent\(/u);
    },
  );

  it("link 4: BillingGate prefers the server verdict over its client read", () => {
    const gate = read("components/capacitor/BillingGate.tsx");

    expect(gate).toContain("useServerIosShell");
    expect(gate).toMatch(/serverVerdict\s*===\s*true\s*\|\|/u);
  });

  it("matches a real shell user-agent and rejects ordinary browsers", () => {
    const shellUa = `Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 ${IOS_SHELL_UA_TOKEN}`;
    const safariUa =
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1";
    const googlebot =
      "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)";

    expect(isIosShellUserAgent(shellUa)).toBe(true);
    expect(isIosShellUserAgent(safariUa)).toBe(false);
    // Crawlers must keep seeing pricing, or the public page stops ranking.
    expect(isIosShellUserAgent(googlebot)).toBe(false);
    expect(isIosShellUserAgent(null)).toBe(false);
    expect(isIosShellUserAgent(undefined)).toBe(false);
    expect(isIosShellUserAgent("")).toBe(false);
  });

  // P2 from adversarial review: the manifest is hand-maintained and nothing
  // proved it complete. A future <BillingGate> added outside the three provider
  // segments would have NO server verdict — the exact 3.1.1 exposure this
  // branch exists to close — with every test still green. Regenerate from the
  // source tree and compare.
  it("the BillingGate manifest is complete — regenerated from the tree", () => {
    // Regenerate in Node rather than shelling out to grep. The previous version
    // ran `grep -rl '<BillingGate' ... || true` through execSync, and that
    // `|| true` is a fail-open: on any machine without grep on PATH — every
    // Windows box, since execSync uses cmd.exe — stdout is empty, the missing
    // binary becomes "no matches", and a genuinely stale manifest would still
    // be compared against an empty list. A directory walk cannot fail that way.
    const walk = (dir: string, acc: string[] = []): string[] => {
      for (const entry of readdirSync(join(repoRoot, dir), {
        withFileTypes: true,
      })) {
        const rel = `${dir}/${entry.name}`;
        if (entry.isDirectory()) walk(rel, acc);
        else if (entry.name.endsWith(".tsx")) acc.push(rel);
      }
      return acc;
    };

    const found = ["app", "components"]
      .flatMap((d) => walk(d))
      .filter((f) => read(f).includes("<BillingGate"))
      .filter((f) => !f.includes("__tests__"))
      .sort();

    const listed = read("docs/internal/planning/BILLING_GATE_ROUTES.txt")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"))
      .sort();

    expect(
      found,
      "BILLING_GATE_ROUTES.txt is stale. Every file rendering a <BillingGate> " +
        "must be listed AND must render under app/dashboard, app/pricing, " +
        "app/compliance, app/billing or app/setup — those are the only segments whose layout " +
        "supplies the server platform verdict.",
    ).toEqual(listed);
  });

  it("every gated file resolves to a provider-covered segment", () => {
    const listed = read("docs/internal/planning/BILLING_GATE_ROUTES.txt")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"));

    // Pages must sit under a covered segment. Shared components cannot declare
    // a route, so they are mapped to their importing page in the manifest
    // comments; assert they are at least not orphaned at the app root.
    const COVERED = [
      "app/dashboard/",
      "app/pricing/",
      "app/compliance/",
      "app/billing/",
      "app/setup/",
    ];
    for (const file of listed) {
      if (!file.startsWith("app/")) continue; // component — checked by importer
      expect(
        COVERED.some((seg) => file.startsWith(seg)),
        `${file} renders a BillingGate but is not under a segment whose layout supplies the server verdict`,
      ).toBe(true);
    }
  });

  it("no BillingGate lives under a force-static route", () => {
    // force-static makes headers() return empty, so the server verdict
    // silently becomes false AND the fail-open response is CDN-cached.
    const gateFiles = read("docs/internal/planning/BILLING_GATE_ROUTES.txt")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"));

    for (const file of gateFiles) {
      const src = read(file);
      expect(
        src,
        `${file} renders a BillingGate and must not be force-static`,
      ).not.toMatch(/dynamic\s*=\s*["']force-static["']/u);
    }
  });
});

describe("iOS shell launch guard (older shells, Apple 3.1.1)", () => {
  const SAFARI =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1";
  const LEGACY_SHELL =
    "Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 Capacitor iOS";

  function run(pathname: string, userAgent: string, platform?: string | (() => string)) {
    const replaced: string[] = [];
    const style: Record<string, string> = {};
    runInNewContext(IOS_SHELL_LAUNCH_GUARD, {
      location: { pathname, replace: (u: string) => replaced.push(u) },
      navigator: { userAgent },
      window: platform
        ? { Capacitor: { getPlatform: typeof platform === "function" ? platform : () => platform } }
        : {},
      document: { documentElement: { style } },
    });
    return { replaced, hidden: style.visibility === "hidden" };
  }

  it.each(["/", "/signup", "/report-check"])(
    "sends a shell on %s to /login before anything paints",
    (path) => {
      expect(run(path, SAFARI, "ios")).toEqual({
        replaced: ["/login"],
        hidden: true,
      });
      expect(run(path, LEGACY_SHELL).replaced).toEqual(["/login"]);
    },
  );

  it("preserves the user-agent fallback when a platform read throws on the report check", () => {
    const unavailable = () => { throw new Error("bridge unavailable"); };
    expect(run("/report-check", LEGACY_SHELL, unavailable)).toEqual({
      replaced: ["/login"],
      hidden: true,
    });
    expect(run("/report-check", SAFARI, unavailable)).toEqual({ replaced: [], hidden: false });
  });

  it("leaves browsers, Android and other pages alone", () => {
    expect(run("/", SAFARI).replaced).toEqual([]);
    expect(run("/", SAFARI, "android").replaced).toEqual([]);
    expect(run("/pricing", LEGACY_SHELL).replaced).toEqual([]);
  });

  it("is inlined in the root layout <head>", () => {
    const root = read("app/layout.tsx");
    expect(root).toMatch(
      /<head>[\s\S]*__html:\s*IOS_SHELL_LAUNCH_GUARD[\s\S]*<\/head>/u,
    );
  });
});
