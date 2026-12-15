import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  dispatchPublicMcp,
  MCP_DEFAULT_PROTOCOL,
  publicMcpToolNames,
} from "@/lib/agent/public-mcp";
import { PRICING_CONFIG } from "@/lib/pricing";

function resultOf(body: unknown): Record<string, unknown> {
  const dispatched = dispatchPublicMcp(body);
  expect(dispatched.status).toBe(200);
  const payload = dispatched.body as { result?: Record<string, unknown>; error?: unknown };
  expect(payload.error).toBeUndefined();
  return payload.result ?? {};
}

describe("public MCP tools", () => {
  it("answers initialize", () => {
    const result = resultOf({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test", version: "0" },
      },
    });
    expect(result.protocolVersion).toBe("2025-06-18");
    expect(result.serverInfo).toEqual({ name: "RestoreAssist", version: "1.0.0" });
    expect(String(result.instructions)).toContain("https://restoreassist.app/start");
  });

  it("falls back to the default protocol for an unknown version", () => {
    const result = resultOf({
      jsonrpc: "2.0",
      id: "a",
      method: "initialize",
      params: { protocolVersion: "1999-01-01" },
    });
    expect(result.protocolVersion).toBe(MCP_DEFAULT_PROTOCOL);
  });

  it("lists only the public read-only tools", () => {
    const result = resultOf({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const tools = result.tools as Array<{ name: string }>;
    expect(tools.map((tool) => tool.name)).toEqual(publicMcpToolNames());
    expect(tools.map((tool) => tool.name)).toEqual([
      "get_product_overview",
      "get_features",
      "get_pricing",
      "get_faq",
      "get_trial_link",
    ]);
  });

  it("returns the published price and the trial link", () => {
    const result = resultOf({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "get_pricing", arguments: {} },
    });
    const structured = result.structuredContent as {
      monthly: { amount: number };
      trial: { startUrl: string; days: number };
    };
    expect(structured.monthly.amount).toBe(PRICING_CONFIG.pricing.monthly.amount);
    expect(structured.trial.days).toBe(PRICING_CONFIG.free.trialDays);
    expect(structured.trial.startUrl).toBe("https://restoreassist.app/start");
    expect(JSON.stringify(result)).not.toMatch(/price_|sk_live|postgres:\/\//);
  });

  it("builds a trial link and ignores arguments that are not campaign keys", () => {
    const result = resultOf({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "get_trial_link",
        arguments: { ref: "grok", utm_source: "chat", token: "secret" },
      },
    });
    const structured = result.structuredContent as { url: string };
    expect(structured.url).toBe(
      "https://restoreassist.app/start?ref=grok&utm_source=chat",
    );
    expect(structured.url).not.toContain("secret");
  });

  it("reports an unknown tool as a tool error, not a crash", () => {
    const result = resultOf({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "list_customers", arguments: {} },
    });
    expect(result.isError).toBe(true);
  });

  it("accepts the initialized notification with an empty response", () => {
    const dispatched = dispatchPublicMcp({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    expect(dispatched.status).toBe(202);
    expect(dispatched.body).toBeNull();
  });

  it("does not read the environment, the database, or a secret", () => {
    const root = join(process.cwd(), "lib/agent");
    for (const file of [
      "public-mcp.ts",
      "public-facts.ts",
      "public-faq.ts",
      "mcp-server-card.ts",
    ]) {
      const source = readFileSync(join(root, file), "utf8");
      expect(source, file).not.toMatch(/process\.env/);
      expect(source, file).not.toMatch(/prisma/);
      expect(source, file).not.toMatch(/STRIPE|DATABASE_URL|NEXTAUTH/);
    }
  });
});
