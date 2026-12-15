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
    expect(last?.headers.get("retry-after")).toBeTruthy();
  });
});
