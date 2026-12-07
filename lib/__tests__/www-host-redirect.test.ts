/**
 * www.restoreassist.app answered 200 with the whole site, so every page lived
 * at two hosts. next.config.mjs redirects the www host to the apex. The rule
 * must match the www host only: matching every host would loop the apex.
 *
 * Next.js reads a `has` value as a regular expression and anchors it
 * (next/dist/shared/lib/router/utils/prepare-destination.js: `^${value}$`).
 * hostMatches() copies that, so these tests judge the pattern the way the
 * server does, not as a plain string.
 */

import { describe, expect, it } from "vitest";

import nextConfig from "../../next.config.mjs";

type Redirect = {
  source: string;
  destination: string;
  permanent?: boolean;
  has?: Array<{ type: string; value?: string }>;
};

async function hostRedirects(): Promise<Redirect[]> {
  const redirects = (await nextConfig.redirects()) as Redirect[];
  return redirects.filter((r) => r.has?.some((h) => h.type === "host"));
}

function hostMatches(rule: Redirect, host: string): boolean {
  return (rule.has ?? []).some(
    (h) => h.type === "host" && new RegExp(`^${h.value}$`).test(host),
  );
}

describe("www host redirect", () => {
  it("sends www to the apex, keeping the path, permanently", async () => {
    const rules = await hostRedirects();
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({
      source: "/:path*",
      destination: "https://restoreassist.app/:path*",
      permanent: true,
    });
    expect(hostMatches(rules[0], "www.restoreassist.app")).toBe(true);
  });

  it("applies to the www host only, so the apex cannot loop", async () => {
    const [rule] = await hostRedirects();
    expect(hostMatches(rule, "restoreassist.app")).toBe(false);
    expect(rule.destination.startsWith("https://restoreassist.app/")).toBe(true);
  });

  it("does not match look-alike hosts: each dot is a literal dot", async () => {
    const [rule] = await hostRedirects();
    for (const host of [
      "www-restoreassist.app",
      "wwwxrestoreassist.app",
      "www.restoreassistxapp",
      "www.restoreassist.app.example.com",
    ]) {
      expect(hostMatches(rule, host), host).toBe(false);
    }
  });

  it("runs before every other redirect", async () => {
    const redirects = (await nextConfig.redirects()) as Redirect[];
    expect(hostMatches(redirects[0], "www.restoreassist.app")).toBe(true);
  });
});
