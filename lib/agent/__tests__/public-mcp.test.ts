import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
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

  it("uses the JSON-RPC codes for an unknown method and a missing tool name", () => {
    const unknown = dispatchPublicMcp({ jsonrpc: "2.0", id: 1, method: "resources/list" });
    expect((unknown.body as { error: { code: number } }).error.code).toBe(-32601);
    const noName = dispatchPublicMcp({ jsonrpc: "2.0", id: 2, method: "tools/call", params: {} });
    expect((noName.body as { error: { code: number } }).error.code).toBe(-32602);
    const numeric = dispatchPublicMcp({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: 5 } });
    expect((numeric.body as { error: { code: number } }).error.code).toBe(-32602);
  });

  it("keeps only string campaign arguments in the trial link", () => {
    const result = resultOf({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "get_trial_link",
        arguments: { ref: { a: 1 }, utm_source: "assistant", utm_medium: 7 },
      },
    });
    const url = (result.structuredContent as { url: string }).url;
    expect(url).toBe("https://restoreassist.app/start?utm_source=assistant");
  });

  it("cuts a long name or method before it is echoed, and refuses a long id", () => {
    const long = "x".repeat(30_000);
    const tool = dispatchPublicMcp({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: long },
    });
    expect(JSON.stringify(tool.body).length).toBeLessThan(1_000);
    const method = dispatchPublicMcp({ jsonrpc: "2.0", id: 2, method: long });
    expect(JSON.stringify(method.body).length).toBeLessThan(1_000);
    const id = dispatchPublicMcp({ jsonrpc: "2.0", id: long, method: "ping" });
    expect((id.body as { id: unknown; error?: { code: number } }).id).toBeNull();
    expect((id.body as { error?: { code: number } }).error?.code).toBe(-32600);
  });

  it("refuses a batch with an invalid-request error", () => {
    const dispatched = dispatchPublicMcp([{ jsonrpc: "2.0", id: 1, method: "ping" }]);
    const body = dispatched.body as { id: unknown; error?: { code: number }; result?: unknown };
    expect(body.error?.code).toBe(-32600);
    expect(body.result).toBeUndefined();
    expect(body.id).toBeNull();
  });

  it("accepts the initialized notification with an empty response", () => {
    const dispatched = dispatchPublicMcp({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    expect(dispatched.status).toBe(202);
    expect(dispatched.body).toBeNull();
  });

  it("copies only a string or a finite number into the reply id", () => {
    let nested: unknown = 0;
    for (let i = 0; i < 6000; i++) nested = [nested];
    const badIds: unknown[] = [
      nested,
      { a: 1 },
      [1],
      true,
      Number.POSITIVE_INFINITY,
    ];
    for (const method of ["ping", "tools/list", "tools/call", "nope"]) {
      for (const id of badIds) {
        const dispatched = dispatchPublicMcp({ jsonrpc: "2.0", id, method });
        const body = dispatched.body as { id: unknown; error?: { code: number } };
        expect(body.id).toBeNull();
        expect(body.error?.code).toBe(-32600);
        // The whole reply must serialise, in both response formats.
        expect(() => JSON.stringify(dispatched.body)).not.toThrow();
      }
    }
    // An invalid envelope with a bad id is also not echoed.
    const envelope = dispatchPublicMcp({ jsonrpc: "1.0", id: nested, method: "ping" });
    expect((envelope.body as { id: unknown }).id).toBeNull();
    expect(() => JSON.stringify(envelope.body)).not.toThrow();
    // A string and a number are still echoed.
    expect((dispatchPublicMcp({ jsonrpc: "2.0", id: "a", method: "ping" }).body as { id: unknown }).id).toBe("a");
    expect((dispatchPublicMcp({ jsonrpc: "2.0", id: 7, method: "ping" }).body as { id: unknown }).id).toBe(7);
  });

  it("reads only the listed product settings, and never puts one in a reply", async () => {
    // The static scan below only sees four files. The catalogue and brand
    // modules those files import read a few settings at import time, so this
    // test watches every read while a fresh copy of the dispatcher loads and
    // answers all five tools.
    const PRODUCT_SETTINGS = new Set([
      "STRIPE_PRICE_MONTHLY",
      "NEXT_PUBLIC_COMPANY_ABN",
      "NEXT_PUBLIC_COMPANY_ADDRESS",
      "NEXT_PUBLIC_SUPPORT_EMAIL",
      "NEXT_PUBLIC_SECURITY_EMAIL",
    ]);
    const SENTINEL = "sentinel-setting-value-7c41e9";
    const reads = new Set<string>();
    const realEnv = process.env;
    const seeded: NodeJS.ProcessEnv = { ...realEnv };
    for (const key of PRODUCT_SETTINGS) seeded[key] = SENTINEL;
    process.env = new Proxy(seeded, {
      get(target, key, receiver) {
        if (typeof key === "string") reads.add(key);
        return Reflect.get(target, key, receiver);
      },
      has(target, key) {
        if (typeof key === "string") reads.add(key);
        return Reflect.has(target, key);
      },
    });
    let replies = "";
    try {
      vi.resetModules();
      const fresh = await import("@/lib/agent/public-mcp");
      let id = 0;
      const requests: Record<string, unknown>[] = [
        { method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } },
        { method: "tools/list" },
        { method: "ping" },
        ...fresh.publicMcpToolNames().map((name) => ({
          method: "tools/call",
          params: { name, arguments: {} },
        })),
      ];
      for (const request of requests) {
        const reply = fresh.dispatchPublicMcp({ jsonrpc: "2.0", id: ++id, ...request });
        // A reply that failed would hide a setting behind an error.
        expect((reply.body as { error?: unknown }).error, JSON.stringify(request)).toBeUndefined();
        replies += JSON.stringify(reply.body);
      }
      expect(id).toBe(3 + fresh.publicMcpToolNames().length);
    } finally {
      process.env = realEnv;
      vi.resetModules();
    }
    expect(replies.length).toBeGreaterThan(0);
    expect(replies).not.toContain(SENTINEL);
    const unexpected = [...reads].filter((key) => !PRODUCT_SETTINGS.has(key));
    expect(unexpected).toEqual([]);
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
