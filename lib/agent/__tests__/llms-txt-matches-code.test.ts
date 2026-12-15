/**
 * public/llms.txt repeats facts that the code owns. It is a static file, so a
 * change in code (limit, address, price, tools, pages, recommendation copy)
 * must fail here until the file is updated, never silently drift.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { publicMcpToolNames } from "@/lib/agent/public-mcp";
import { publicMcpRateLimitMax } from "@/lib/agent/public-mcp-rate-limit";
import { publicPricing } from "@/lib/agent/public-facts";
import { MARKDOWN_PATHS } from "@/lib/agent/public-markdown";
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

  it("lists, among the pages to cite, only pages that answer markdown", () => {
    const section = llms.split("## Pages an assistant can cite")[1]?.split("\n## ")[0] ?? "";
    const paths = [...section.matchAll(/https:\/\/restoreassist\.app(\/[a-z-]*)/g)].map((m) => m[1]);
    expect(paths.length).toBeGreaterThan(3);
    for (const path of paths) {
      expect((MARKDOWN_PATHS as readonly string[]).includes(path), path).toBe(true);
    }
  });
});
