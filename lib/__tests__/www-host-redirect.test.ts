/**
 * www.restoreassist.app answered 200 with the whole site, so every page lived
 * at two hosts. next.config.mjs redirects the www host to the apex. The rule
 * must match the www host only: matching every host would loop the apex.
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

describe("www host redirect", () => {
  it("sends www to the apex, keeping the path, permanently", async () => {
    const rules = await hostRedirects();
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({
      source: "/:path*",
      destination: "https://restoreassist.app/:path*",
      permanent: true,
      has: [{ type: "host", value: "www.restoreassist.app" }],
    });
  });

  it("applies to the www host only, so the apex cannot loop", async () => {
    const [rule] = await hostRedirects();
    const hosts = (rule.has ?? []).map((h) => h.value);
    expect(hosts).toEqual(["www.restoreassist.app"]);
    expect(hosts).not.toContain("restoreassist.app");
    expect(rule.destination.startsWith("https://restoreassist.app/")).toBe(true);
  });

  it("runs before every other redirect", async () => {
    const redirects = (await nextConfig.redirects()) as Redirect[];
    expect(redirects[0].has?.[0]?.value).toBe("www.restoreassist.app");
  });
});
