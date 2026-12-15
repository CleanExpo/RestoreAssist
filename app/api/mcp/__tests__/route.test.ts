import { beforeEach, describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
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
    expect(response.status).toBe(200);
    expect((await response.json()).error.code).toBe(-32700);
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
