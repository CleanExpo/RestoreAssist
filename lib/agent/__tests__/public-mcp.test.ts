import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  dispatchPublicMcp,
  MCP_DEFAULT_PROTOCOL,
  MCP_PROTOCOL_VERSIONS,
  publicMcpToolNames,
} from "@/lib/agent/public-mcp";
import { MCP_SERVER_CARD } from "@/lib/agent/mcp-server-card";
import { PRICING_CONFIG } from "@/lib/pricing";

function resultOf(body: unknown): Record<string, unknown> {
  const dispatched = dispatchPublicMcp(body);
  expect(dispatched.status).toBe(200);
  const payload = dispatched.body as { result?: Record<string, unknown>; error?: unknown };
  expect(payload.error).toBeUndefined();
  return payload.result ?? {};
}

describe("public MCP tools", () => {
  const CLIENT = { capabilities: {}, clientInfo: { name: "test", version: "0" } };

  it("refuses initialize without the fields both listed revisions require", () => {
    const good = { protocolVersion: "2025-11-25", ...CLIENT };
    const code = (params: unknown) =>
      (dispatchPublicMcp({ jsonrpc: "2.0", id: 1, method: "initialize", params }).body as {
        error?: { code: number };
      }).error?.code;
    expect(code(good)).toBeUndefined();
    expect(code(undefined)).toBe(-32602);
    for (const key of ["protocolVersion", "capabilities", "clientInfo"]) {
      for (const bad of [undefined, null, 5, []]) {
        expect(code({ ...good, [key]: bad }), `${key} ${JSON.stringify(bad)}`).toBe(-32602);
      }
    }
    for (const clientInfo of [{ name: "a" }, { version: "1" }, { name: 1, version: "1" }]) {
      expect(code({ ...good, clientInfo }), JSON.stringify(clientInfo)).toBe(-32602);
    }
  });

  // A message with no id is a notification whatever its method is called, and
  // one with a result or an error is a response. Neither may be answered.
  it("answers no body to any notification or response, and 400 to what is none of the three", () => {
    for (const message of [
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", method: "tools/list" },
      { jsonrpc: "2.0", method: "initialize", params: {} },
      { jsonrpc: "2.0", id: 1, result: {} },
      { jsonrpc: "2.0", id: "a", error: { code: -1, message: "x" } },
    ]) {
      expect(dispatchPublicMcp(message), JSON.stringify(message)).toEqual({ status: 202, body: null });
    }
    for (const message of [
      {}, 5, null, [], { jsonrpc: "2.0" }, { jsonrpc: "2.0", id: 1 }, { method: "ping", id: 1 },
      { jsonrpc: "2.0", id: null, method: "ping" }, { jsonrpc: "2.0", id: [1], method: "ping" },
    ]) {
      const reply = dispatchPublicMcp(message);
      expect(reply.status, JSON.stringify(message)).toBe(400);
      expect((reply.body as { error: { code: number } }).error.code).toBe(-32600);
    }
  });

  // Limits from modelcontextprotocol/ext-server-card schema.json (v1).
  it("publishes a server card inside the limits of the schema it names", () => {
    expect(MCP_SERVER_CARD.$schema).toMatch(/\/v1\/server-card\.schema\.json$/);
    expect(MCP_SERVER_CARD.name).toMatch(/^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/);
    for (const text of [MCP_SERVER_CARD.description, MCP_SERVER_CARD.title]) {
      expect(text.length).toBeGreaterThan(0);
      expect(text.length).toBeLessThanOrEqual(100);
    }
    expect(MCP_SERVER_CARD.remotes[0].type).toBe("streamable-http");
  });

  it("lets a browser client on another origin read the server card", async () => {
    const { GET, OPTIONS } = await import("@/app/.well-known/mcp/server-card.json/route");
    const reply = GET();
    expect(reply.headers.get("content-type")).toContain("application/mcp-server-card+json");
    expect(await reply.json()).toEqual(JSON.parse(JSON.stringify(MCP_SERVER_CARD)));
    for (const headers of [reply.headers, OPTIONS().headers]) {
      expect(headers.get("access-control-allow-origin")).toBe("*");
      expect(headers.get("access-control-allow-methods")).toContain("GET");
      expect(headers.get("access-control-allow-headers")).toBe("Content-Type, If-None-Match");
    }
  });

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

  // Each listed version is a promise that the server follows that revision.
  // From 2026-07-28 on, a server MUST answer server/discover and the initialize
  // handshake is gone, so a version may be listed only when this server does
  // what that revision asks.
  it("lists only revisions it implements, in the handshake and on the server card", () => {
    expect(MCP_PROTOCOL_VERSIONS).toContain(MCP_DEFAULT_PROTOCOL);
    expect(MCP_SERVER_CARD.remotes[0].supportedProtocolVersions).toEqual([...MCP_PROTOCOL_VERSIONS]);
    const discover = dispatchPublicMcp({ jsonrpc: "2.0", id: 1, method: "server/discover" });
    const answersDiscover = (discover.body as { error?: unknown }).error === undefined;
    for (const version of MCP_PROTOCOL_VERSIONS) {
      const result = resultOf({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: version, ...CLIENT },
      });
      expect(result.protocolVersion).toBe(version);
      if (String(version) >= "2026-07-28") expect(answersDiscover, version).toBe(true);
    }
  });

  it("refuses params and arguments that are not objects, and allows them to be left out", () => {
    const code = (message: Record<string, unknown>) =>
      (dispatchPublicMcp({ jsonrpc: "2.0", id: 1, ...message }).body as { error?: { code: number } })
        .error?.code;
    for (const bad of [5, "x", true, [1]]) {
      expect(code({ method: "ping", params: bad }), JSON.stringify(bad)).toBe(-32602);
      expect(code({ method: "initialize", params: bad }), JSON.stringify(bad)).toBe(-32602);
      expect(
        code({ method: "tools/call", params: { name: "get_trial_link", arguments: bad } }),
        JSON.stringify(bad),
      ).toBe(-32602);
    }
    expect(code({ method: "ping" })).toBeUndefined();
    expect(code({ method: "tools/call", params: { name: "get_trial_link" } })).toBeUndefined();
  });

  it("falls back to the default protocol for an unknown version", () => {
    const result = resultOf({
      jsonrpc: "2.0",
      id: "a",
      method: "initialize",
      params: { protocolVersion: "1999-01-01", ...CLIENT },
    });
    expect(result.protocolVersion).toBe(MCP_DEFAULT_PROTOCOL);
    // The spec asks for the latest revision the server supports.
    expect(result.protocolVersion).toBe([...MCP_PROTOCOL_VERSIONS].sort().at(-1));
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

  it("builds a trial link from the campaign keys", () => {
    const result = resultOf({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "get_trial_link", arguments: { ref: "grok", utm_source: "chat" } },
    });
    expect(result.isError).toBeUndefined();
    expect((result.structuredContent as { url: string }).url).toBe(
      "https://restoreassist.app/start?ref=grok&utm_source=chat",
    );
  });

  // Every tool publishes a schema, so every tool must hold callers to it. The
  // loop reads the published list: a new tool is covered without an edit here.
  it("refuses arguments the published schema does not allow, for every tool", () => {
    const tools = resultOf({ jsonrpc: "2.0", id: 1, method: "tools/list" }).tools as Array<{
      name: string;
      inputSchema: { properties: Record<string, { type: string }>; additionalProperties: boolean };
    }>;
    const call = (name: string, args: Record<string, unknown>) =>
      resultOf({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    let typed = 0;
    for (const tool of tools) {
      expect(tool.inputSchema.additionalProperties, tool.name).toBe(false);
      expect(call(tool.name, {}).isError, tool.name).toBeUndefined();
      for (const key of ["token", "toString"]) {
        const refused = call(tool.name, { [key]: "argument-value" });
        expect(refused.isError, `${tool.name} ${key}`).toBe(true);
        expect(JSON.stringify(refused)).toContain(key);
        expect(JSON.stringify(refused)).not.toContain("argument-value");
      }
      for (const [key, property] of Object.entries(tool.inputSchema.properties)) {
        expect(property.type, key).toBe("string");
        for (const bad of [7, null, { a: 1 }, ["x"], true]) {
          expect(call(tool.name, { [key]: bad }).isError, `${key} ${JSON.stringify(bad)}`).toBe(true);
          typed += 1;
        }
      }
      expect(JSON.stringify(call(tool.name, { ["k".repeat(30_000)]: 1 })).length).toBeLessThan(1_000);
    }
    expect(typed).toBe(30);
  });

  it("answers an unknown tool with the invalid-params error", () => {
    const dispatched = dispatchPublicMcp({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "list_customers", arguments: {} },
    });
    const body = dispatched.body as { id: unknown; error?: { code: number; message: string } };
    expect(body.id).toBe(5);
    expect(body.error?.code).toBe(-32602);
    expect(body.error?.message).toContain("list_customers");
  });

  it("states every report pack price in the text, not only in the structured result", () => {
    const result = resultOf({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "get_pricing" },
    });
    const text = (result.content as Array<{ text: string }>)[0].text;
    const packs = Object.values(PRICING_CONFIG.addons);
    expect(packs.length).toBeGreaterThan(0);
    for (const pack of packs) {
      expect(text).toContain(`${pack.displayName}: $${pack.amount} AUD`);
    }
  });

  it("uses the JSON-RPC codes for an unknown method and a missing tool name", () => {
    const unknown = dispatchPublicMcp({ jsonrpc: "2.0", id: 1, method: "resources/list" });
    expect((unknown.body as { error: { code: number } }).error.code).toBe(-32601);
    const noName = dispatchPublicMcp({ jsonrpc: "2.0", id: 2, method: "tools/call", params: {} });
    expect((noName.body as { error: { code: number } }).error.code).toBe(-32602);
    const numeric = dispatchPublicMcp({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: 5 } });
    expect((numeric.body as { error: { code: number } }).error.code).toBe(-32602);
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

  it("copies only a string or an exact integer into the reply id", () => {
    let nested: unknown = 0;
    for (let i = 0; i < 6000; i++) nested = [nested];
    const badIds: unknown[] = [
      nested,
      { a: 1 },
      [1],
      true,
      Number.POSITIVE_INFINITY,
      1.5,
      // JSON.parse has already rounded this one, so the caller could not match it.
      JSON.parse("9007199254740993"),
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
        { method: "initialize", params: { protocolVersion: "2025-06-18", ...CLIENT } },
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
