import { beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { MCP_DEFAULT_PROTOCOL, MCP_PROTOCOL_VERSIONS } from "@/lib/agent/public-mcp";
import { resetPublicMcpRateLimitForTests } from "@/lib/agent/public-mcp-rate-limit";

beforeEach(() => {
  resetPublicMcpRateLimitForTests();
});

async function post(body: unknown, accept = "application/json, text/event-stream") {
  const { POST } = await import("../route");
  return POST(
    new NextRequest("https://restoreassist.app/api/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept,
        "x-forwarded-for": "203.0.113.5",
      },
      body: JSON.stringify(body),
    }),
  );
}

describe("POST /api/mcp", () => {
  it("answers initialize and tools/list", async () => {
    const init = await post({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "curl", version: "0" },
      },
    });
    expect(init.status).toBe(200);
    expect(init.headers.get("content-type")).toContain("application/json");
    const initBody = await init.json();
    expect(initBody.result.protocolVersion).toBe("2025-06-18");
    expect(initBody.result.serverInfo.name).toBe("RestoreAssist");

    const list = await post({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const listBody = await list.json();
    expect(listBody.result.tools.map((tool: { name: string }) => tool.name)).toContain(
      "get_trial_link",
    );
  });

  it("rejects a body whose UTF-8 size exceeds 32 KB", async () => {
    const { POST } = await import("../route");
    const wide = "é".repeat(20_000);
    expect(wide.length).toBeLessThan(32_768);
    const response = await POST(
      new NextRequest("https://restoreassist.app/api/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          "x-forwarded-for": "203.0.113.9",
        },
        body: wide,
      }),
    );
    expect(response.status).toBe(413);
  });

  it("still answers 413 when the oversize body cannot be cancelled", async () => {
    const { POST } = await import("../route");
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(20_000));
      },
      cancel() {
        throw new Error("cancel failed");
      },
    });
    const response = await POST(
      new NextRequest("https://restoreassist.app/api/mcp", {
        method: "POST",
        headers: { accept: "application/json", "x-forwarded-for": "203.0.113.15" },
        body,
        duplex: "half",
      } as never),
    );
    expect(response.status).toBe(413);
  });

  it("answers 400 when the request body cannot be read", async () => {
    const { POST } = await import("../route");
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("upload aborted"));
      },
    });
    const response = await POST(
      new NextRequest("https://restoreassist.app/api/mcp", {
        method: "POST",
        headers: { accept: "application/json", "x-forwarded-for": "203.0.113.17" },
        body,
        duplex: "half",
      } as never),
    );
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe(-32600);
  });

  it("answers a body that is not valid UTF-8 with a parse error", async () => {
    const { POST } = await import("../route");
    const bytes = new TextEncoder().encode('{"jsonrpc":"2.0","id":"?","method":"ping"}');
    bytes[bytes.indexOf("?".charCodeAt(0))] = 0xff;
    const response = await POST(
      new NextRequest("https://restoreassist.app/api/mcp", {
        method: "POST",
        headers: { accept: "application/json", "x-forwarded-for": "203.0.113.16" },
        body: bytes,
      }),
    );
    expect((await response.json()).error?.code).toBe(-32700);
  });

  // DigitalOcean App Platform sends X-Forwarded-For as "<visitor>, <edge>",
  // and the edge address is shared. It sets DO-Connecting-IP to the visitor.
  it("gives each visitor behind one DigitalOcean edge address their own budget", async () => {
    const { POST } = await import("../route");
    const { publicMcpRateLimitMax } = await import("@/lib/agent/public-mcp-rate-limit");
    const send = (visitor: string | null) =>
      POST(
        new NextRequest("https://restoreassist.app/api/mcp", {
          method: "POST",
          headers: {
            accept: "application/json",
            "x-forwarded-for": `${visitor ?? "198.51.100.9"}, 203.0.113.200`,
            ...(visitor ? { "do-connecting-ip": visitor } : {}),
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
        }),
      );
    for (let i = 0; i < publicMcpRateLimitMax(); i++) {
      expect((await send("198.51.100.1")).status).toBe(200);
    }
    expect((await send("198.51.100.1")).status).toBe(429);
    expect((await send("198.51.100.2")).status).toBe(200);
    // Without the platform header the last forwarded entry is still the key.
    expect((await send(null)).headers.get("x-ratelimit-remaining")).toBe("29");
    expect((await send(null)).headers.get("x-ratelimit-remaining")).toBe("28");
  });

  it("forgets expired addresses without resetting an active budget", async () => {
    const {
      publicMcpRateLimitEntriesForTests,
      takePublicMcpRateLimit,
    } = await import("@/lib/agent/public-mcp-rate-limit");
    const { publicMcpRateLimitMax } = await import("@/lib/agent/public-mcp-rate-limit");
    // 70 addresses seen at t=0 (they expire at 60 s) and one live address
    // that has used 3 of its calls at t=10 s.
    for (let i = 0; i < 70; i++) takePublicMcpRateLimit(`old-${i}`, 0);
    for (let i = 0; i < 3; i++) {
      expect(takePublicMcpRateLimit("active", 10_000).ok).toBe(true);
    }
    // Nothing has expired yet, so nothing may have been dropped.
    expect(publicMcpRateLimitEntriesForTests()).toBe(71);

    // At 65 s the 70 old addresses have expired and the live one has not.
    // Pruning runs inside this call (71 entries is over its threshold).
    const next = takePublicMcpRateLimit("active", 65_000);
    expect(next).toEqual({ ok: true, remaining: publicMcpRateLimitMax() - 4 });
    expect(publicMcpRateLimitEntriesForTests()).toBe(1);
  });

  it("answers the non-POST and header cases", async () => {
    const { GET, OPTIONS } = await import("../route");
    const get = GET();
    expect(get.status).toBe(405);
    expect(get.headers.get("allow")).toBe("POST, OPTIONS");
    const options = OPTIONS();
    expect(options.status).toBe(204);
    expect(options.headers.get("access-control-allow-origin")).toBe("*");
    expect(options.headers.get("access-control-allow-methods")).toBe("POST, OPTIONS");

    const wrongAccept = await post({ jsonrpc: "2.0", id: 1, method: "ping" }, "text/html");
    expect(wrongAccept.status).toBe(406);

    const first = await post({ jsonrpc: "2.0", id: 1, method: "ping" });
    expect(first.status).toBe(200);
    expect(first.headers.get("x-ratelimit-remaining")).toBe("29");
    expect(first.headers.get("x-ratelimit-limit")).toBe("30");
    expect(first.headers.get("access-control-allow-origin")).toBe("*");
    expect(first.headers.get("cache-control")).toBe("no-store");

    const note = await post({ jsonrpc: "2.0", method: "notifications/initialized" });
    expect(note.status).toBe(202);
    expect(await note.text()).toBe("");
  });

  // Each row is one Accept header and the format the caller said it can read.
  // A range with quality 0 is a refusal, in any letter case (RFC 9110 12.4.2).
  it.each([
    ["application/json, text/event-stream", "application/json"],
    ["*/*", "application/json"],
    ["application/*", "application/json"],
    ["application/json;q=0, text/event-stream", "text/event-stream"],
    ["application/json;Q=0, text/event-stream", "text/event-stream"],
    ["application/json;q=0.2, text/event-stream", "text/event-stream"],
    ["text/event-stream;q=0, application/json", "application/json"],
    ["application/json;q=0", null],
    ["text/event-stream;q=0", null],
    ["*/*;q=0", null],
    ["application/jsonp", null],
    ['application/json;x="a,b";q=0, text/event-stream', "text/event-stream"],
    ["application/json; charset=utf-8", "application/json"],
    ["application/json;q=high, text/event-stream;q=0.1", "text/event-stream"],
    ["text/html", null],
  ])("answers Accept %s in a format the caller accepts", async (accept, expected) => {
    const response = await post({ jsonrpc: "2.0", id: 1, method: "ping" }, accept);
    if (expected === null) {
      expect(response.status).toBe(406);
      return;
    }
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain(expected);
  });

  it("answers a request with no Accept header as JSON", async () => {
    const { POST } = await import("../route");
    const response = await POST(
      new NextRequest("https://restoreassist.app/api/mcp", {
        method: "POST",
        headers: { "x-forwarded-for": "203.0.113.12" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
  });

  // A client on the 2026-07-28 revision sends that version first, with no
  // initialize. HTTP 400 with an ordinary JSON-RPC error is what that revision
  // defines as "this is an older server, send initialize". A 200 is not.
  it("sends a client on an unsupported revision back to initialize", async () => {
    const { POST } = await import("../route");
    const send = (version: string, method: string) =>
      POST(
        new NextRequest("https://restoreassist.app/api/mcp", {
          method: "POST",
          headers: {
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": version,
            "x-forwarded-for": "203.0.113.13",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method,
            ...(method === "initialize"
              ? {
                  params: {
                    protocolVersion: version,
                    capabilities: {},
                    clientInfo: { name: "test", version: "0" },
                  },
                }
              : {}),
          }),
        }),
      );
    for (const method of ["server/discover", "tools/list", "tools/call"]) {
      const refused = await send("2026-07-28", method);
      expect(refused.status, method).toBe(400);
      const body = await refused.json();
      expect(body.id, method).toBeNull();
      // -32020 to -32099 mark a server that speaks the newer revision.
      expect(body.error.code, method).toBe(-32600);
      for (const version of MCP_PROTOCOL_VERSIONS) {
        expect(body.error.message, method).toContain(version);
      }
    }
    expect((await send("not-a-version", "ping")).status).toBe(400);
    const handshake = await send("2026-07-28", "initialize");
    expect(handshake.status).toBe(200);
    expect((await handshake.json()).result.protocolVersion).toBe(MCP_DEFAULT_PROTOCOL);
    for (const version of MCP_PROTOCOL_VERSIONS) {
      expect((await send(version, "tools/list")).status, version).toBe(200);
    }
  });

  it("answers an event-stream-only client with an event", async () => {
    const response = await post({ jsonrpc: "2.0", id: 9, method: "ping" }, "text/event-stream");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const text = await response.text();
    expect(text.startsWith("event: message\ndata: ")).toBe(true);
    expect(JSON.parse(text.slice("event: message\ndata: ".length))).toEqual({
      jsonrpc: "2.0",
      id: 9,
      result: {},
    });
  });

  it("answers a body that is not JSON with a parse error", async () => {
    const { POST } = await import("../route");
    const response = await POST(
      new NextRequest("https://restoreassist.app/api/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", "x-forwarded-for": "203.0.113.11" },
        body: "{not json",
      }),
    );
    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe(-32700);
  });

  it.each(["", "{"])("answers the body %j with a parse error in the format the caller accepts", async (raw) => {
    const { POST } = await import("../route");
    const send = (accept: string) =>
      POST(
        new NextRequest("https://restoreassist.app/api/mcp", {
          method: "POST",
          headers: { accept, "x-forwarded-for": "203.0.113.14" },
          body: raw,
        }),
      );
    expect((await (await send("application/json")).json()).error.code).toBe(-32700);
    const stream = await send("text/event-stream");
    expect(stream.headers.get("content-type")).toContain("text/event-stream");
    expect(await stream.text()).toContain("-32700");
  });

  it("keeps a table bounded under a flood of distinct addresses", async () => {
    const {
      publicMcpRateLimitEntriesForTests,
      publicMcpRateLimitKeyLimit,
      takePublicMcpRateLimit,
    } = await import("@/lib/agent/public-mcp-rate-limit");
    const limit = publicMcpRateLimitKeyLimit();
    for (let i = 0; i < limit; i++) expect(takePublicMcpRateLimit(`flood-${i}`, 5_000).ok).toBe(true);
    expect(publicMcpRateLimitEntriesForTests()).toBe(limit);
    // A new address is refused, and the table does not grow.
    const refused = takePublicMcpRateLimit("one-more", 5_001);
    expect(refused.ok).toBe(false);
    expect(publicMcpRateLimitEntriesForTests()).toBe(limit);
    // An address already held still works.
    expect(takePublicMcpRateLimit("flood-0", 5_002).ok).toBe(true);
    // Once those expire the table accepts new addresses again.
    expect(takePublicMcpRateLimit("one-more", 70_000).ok).toBe(true);
  });

  it("cuts a long address to one key", async () => {
    const { publicMcpRateLimitEntriesForTests, publicMcpRateLimitMax, takePublicMcpRateLimit } =
      await import("@/lib/agent/public-mcp-rate-limit");
    const stem = "a".repeat(64);
    for (let i = 0; i < publicMcpRateLimitMax(); i++) {
      expect(takePublicMcpRateLimit(`${stem}${i}`, 1_000).ok).toBe(true);
    }
    expect(publicMcpRateLimitEntriesForTests()).toBe(1);
    expect(takePublicMcpRateLimit(`${stem}zzz`, 1_000).ok).toBe(false);
  });

  it("rate-limits a noisy caller", async () => {
    const { publicMcpRateLimitMax } = await import("@/lib/agent/public-mcp-rate-limit");
    // The loop below follows the constant, so bound the constant itself: a
    // public no-session endpoint must stay at or under 60 calls a minute.
    expect(publicMcpRateLimitMax()).toBeGreaterThan(0);
    expect(publicMcpRateLimitMax()).toBeLessThanOrEqual(60);
    let last: Response | null = null;
    for (let i = 0; i < publicMcpRateLimitMax() + 1; i++) {
      last = await post({ jsonrpc: "2.0", id: i, method: "ping" });
    }
    expect(last?.status).toBe(429);
    const retryAfter = Number(last?.headers.get("retry-after"));
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);
  });
});
