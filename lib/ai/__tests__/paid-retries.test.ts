// One budget hold covers one paid attempt. These run the real Anthropic SDK
// over a stubbed fetch: a mocked SDK would hide the retries it makes itself.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const settle = vi.hoisted(() => vi.fn());
vi.mock("@/lib/usage/log-usage", async (orig) => ({
  ...(await orig<typeof import("@/lib/usage/log-usage")>()),
  settleAiUsage: settle,
  logAiUsage: vi.fn(),
}));
vi.mock("@/lib/ai/budget-guard", async (orig) => ({
  ...(await orig<typeof import("@/lib/ai/budget-guard")>()),
  reserveWorkspaceBudget: vi.fn(async () => ({ ok: true, reservationId: "res_1" })),
}));
vi.mock("@/lib/ai/resolve-workspace-ai-key", () => ({
  resolveWorkspaceAiKey: async () => ({ workspaceId: "ws_1", apiKey: "test-key" }),
}));
vi.mock("@/lib/workspace/provider-connections", () => ({
  getProviderApiKey: async () => "test-key",
}));

import { byokDispatch } from "../byok-client";
import { workspaceByokDispatch } from "../workspace-byok-dispatch";
import { enhanceReportProse } from "@/lib/assessments/ai-prose";
import { importSketchFromImage } from "@/lib/services/ai/import-sketch-from-image";

const fetchStub = vi.fn();
const reply = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
const refusal = (status: number) =>
  reply(status, { type: "error", error: { type: "x", message: "no" } }, { "retry-after-ms": "1" });
const answer = (text: string) =>
  reply(200, {
    id: "msg_1",
    type: "message",
    role: "assistant",
    content: [{ type: "text", text }],
    usage: { input_tokens: 10, output_tokens: 5 },
  });

beforeEach(() => {
  fetchStub.mockReset();
  settle.mockReset();
  vi.stubGlobal("fetch", fetchStub);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const byok = () =>
  byokDispatch({ model: "claude-sonnet-5-5", apiKey: "test-key", systemPrompt: "s", userPrompt: "u" });
const sketch = () =>
  importSketchFromImage({ apiKey: "test-key", base64Image: "AAAA", mediaType: "image/png" });
const prose = () =>
  enhanceReportProse({
    domain: "WATER",
    sections: [{ heading: "h", body: "b" }],
    workspaceId: "ws_1",
    userId: "u_1",
  });

describe.each([
  ["workspace dispatch client", byok],
  ["floor-plan read", sketch],
  ["report prose", prose],
])("%s", (_name, run) => {
  it.each([
    ["a dropped connection", () => Promise.reject(new TypeError("fetch failed"))],
    ["a server error", async () => refusal(500)],
  ])("makes one attempt after %s, which may have been billed", async (_why, fail) => {
    fetchStub.mockImplementationOnce(fail).mockImplementation(async () => answer('{"body":"x"}'));
    await Promise.resolve(run()).catch(() => undefined);
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });

  it.each([429, 529])("still retries a %i, which is never billed", async (status) => {
    fetchStub
      .mockImplementationOnce(async () => refusal(status))
      .mockImplementation(async () => answer('{"body":"x"}'));
    await run();
    expect(fetchStub).toHaveBeenCalledTimes(2);
  });

  it("stops after two retries", async () => {
    fetchStub.mockImplementation(async () => refusal(429));
    await Promise.resolve(run()).catch(() => undefined);
    expect(fetchStub).toHaveBeenCalledTimes(3);
  });
});

describe("what a failed workspace call counts", () => {
  const call = (model: "claude-sonnet-5-5" | "gpt-5.4" | "gemini-3.1-pro-preview") =>
    workspaceByokDispatch({ workspaceId: "ws_1", model, systemPrompt: "s", userPrompt: "u" });
  const charged = () => (settle.mock.calls.at(-1)?.[1] as { estimatedCostUsd: number }).estimatedCostUsd;

  it.each(["gpt-5.4", "gemini-3.1-pro-preview"] as const)(
    "%s: keeps the hold for a 500 whose message happens to contain 429 and 401",
    async (model) => {
      fetchStub.mockImplementation(async () => reply(500, { error: "request 4290401 failed" }));
      await expect(call(model)).rejects.toThrow();
      expect(charged()).toBeGreaterThan(0);
    },
  );

  it("keeps the hold for a billed reply that can't be parsed", async () => {
    fetchStub.mockImplementation(async () => new Response("401 429 not json", { status: 200 }));
    await expect(call("gpt-5.4")).rejects.toThrow();
    expect(charged()).toBeGreaterThan(0);
  });

  it.each(["claude-sonnet-5-5", "gpt-5.4", "gemini-3.1-pro-preview"] as const)(
    "%s: counts nothing for a refused key",
    async (model) => {
      fetchStub.mockImplementation(async () => refusal(401));
      await expect(call(model)).rejects.toThrow();
      expect(charged()).toBe(0);
    },
  );
});
