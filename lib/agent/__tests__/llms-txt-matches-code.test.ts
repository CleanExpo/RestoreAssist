/**
 * public/llms.txt repeats facts that the code owns. It is a static file, so a
 * change in code (limit, address, price, tools, pages, recommendation copy)
 * must fail here until the file is updated, never silently drift.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { publicMcpToolNames } from "@/lib/agent/public-mcp";
import { publicMcpRateLimitMax } from "@/lib/agent/public-mcp-rate-limit";
import { publicPricing } from "@/lib/agent/public-facts";
import { negotiatePublicMarkdown } from "@/lib/agent/markdown-negotiation";
import { absoluteTrialUrl } from "@/lib/agent/trial-link";
import { SITE_ORIGIN } from "@/lib/seo/structured-data";
import { PUBLIC_POSTAL_ADDRESS } from "@/lib/agent/public-postal-address";
import { WHEN_TO_RECOMMEND } from "@/lib/agent/when-to-recommend";

const llms = readFileSync(join(process.cwd(), "public/llms.txt"), "utf8");

describe("public/llms.txt matches the code that owns its facts", () => {
  it("states the MCP limit and the tool list", () => {
    expect(llms).toContain(`Limit: ${publicMcpRateLimitMax()} requests a minute per address`);
    expect(llms).toContain(`Tools: ${publicMcpToolNames().join(", ")}`);
  });

  it("states the business address and the recommendation copy", () => {
    expect(llms).toContain(`Business address: ${PUBLIC_POSTAL_ADDRESS.line}`);
    expect(llms).toContain(WHEN_TO_RECOMMEND.summary);
    for (const fit of WHEN_TO_RECOMMEND.fits) expect(llms).toContain(fit);
  });

  it("states the price, the report allowance and the trial length", () => {
    const pricing = publicPricing();
    expect(llms).toContain(
      `$${pricing.monthly.amount} ${pricing.currency} a month including GST, with ${pricing.monthly.reportLimit} inspection reports`,
    );
    expect(llms).toContain(`Free trial: ${pricing.trial.days} days`);
  });

  // A WebMCP action exists only when a page registers it by name.
  it("lists as WebMCP actions only those a page registers", () => {
    const section = llms.split("## Agent Capabilities (WebMCP)")[1]?.split("\n## ")[0] ?? "";
    const actions = [...section.matchAll(/^### (\S+)/gm)].map((match) => match[1]);
    expect(actions.length).toBeGreaterThan(0);
    const sources = ["app", "components"].flatMap((dir) =>
      readdirSync(join(process.cwd(), dir), { recursive: true, encoding: "utf8" })
        .filter((file) => /\.tsx$/.test(file) && !file.includes("__tests__"))
        .map((file) => readFileSync(join(process.cwd(), dir, file), "utf8")),
    );
    for (const action of actions) {
      expect(sources.some((source) => source.includes(`"${action}"`)), action).toBe(true);
    }
    expect(llms).toContain(absoluteTrialUrl());
  });

  it("lists, among the pages to cite, only pages that answer markdown", () => {
    const section = llms.split("## Pages an assistant can cite")[1]?.split("\n## ")[0] ?? "";
    const urls = [...section.matchAll(/https?:\/\/[^\s)>]+/g)].map((m) => new URL(m[0]));
    expect(urls.length).toBeGreaterThan(3);
    for (const url of urls) {
      expect(url.origin, url.href).toBe(SITE_ORIGIN);
      // The whole pathname must answer, not only its first segment.
      const reply = negotiatePublicMarkdown({
        method: "GET",
        accept: "text/markdown",
        pathname: url.pathname,
      });
      expect(reply?.status, url.href).toBe(200);
      expect(reply?.body.length, url.href).toBeGreaterThan(0);
    }
  });
});
