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

  it("rate-limits a noisy caller", async () => {
    const { publicMcpRateLimitMax } = await import("@/lib/agent/public-mcp-rate-limit");
    let last: Response | null = null;
    for (let i = 0; i < publicMcpRateLimitMax() + 1; i++) {
      last = await post({ jsonrpc: "2.0", id: i, method: "ping" });
    }
    expect(last?.status).toBe(429);
    expect(last?.headers.get("retry-after")).toBeTruthy();
  });
});
