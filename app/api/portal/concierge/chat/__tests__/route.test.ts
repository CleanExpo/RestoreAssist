import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const generateTextMock = vi.fn(async () => ({ text: "Try /portal/help/access." }));
vi.mock("ai", () => ({
  generateText: (args: unknown) => generateTextMock(args),
}));

vi.mock("@/lib/ai/openrouter", () => ({
  createMargotModel: () => ({ id: "margot" }),
  getOpenRouterApiKey: vi.fn(() => "platform-key"),
}));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: vi.fn() }));
vi.mock("@/lib/portal/client-jwt", () => ({
  authenticateClientRequest: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    report: { count: vi.fn() },
    reportApproval: { count: vi.fn() },
  },
}));

import { getOpenRouterApiKey } from "@/lib/ai/openrouter";
import { applyRateLimit } from "@/lib/rate-limiter";
import { authenticateClientRequest } from "@/lib/portal/client-jwt";
import { prisma } from "@/lib/prisma";
import { POST } from "../route";

const rateLimit = applyRateLimit as unknown as ReturnType<typeof vi.fn>;
const authClient = authenticateClientRequest as unknown as ReturnType<
  typeof vi.fn
>;
const orKey = getOpenRouterApiKey as unknown as ReturnType<typeof vi.fn>;

function post(
  body: unknown = {
    messages: [{ role: "user", content: "How do I sign in?" }],
    pageContext: "portal.login",
  },
) {
  return new Request("https://restoreassist.app/api/portal/concierge/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }) as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.CLIENT_CONCIERGE_ENABLED = "true";
  rateLimit.mockResolvedValue(null);
  authClient.mockResolvedValue(null);
  orKey.mockReturnValue("platform-key");
});

afterEach(() => {
  delete process.env.CLIENT_CONCIERGE_ENABLED;
});

describe("POST /api/portal/concierge/chat", () => {
  it("returns 404 when feature flag is off", async () => {
    process.env.CLIENT_CONCIERGE_ENABLED = "false";
    const res = await POST(post());
    expect(res.status).toBe(404);
    expect(generateTextMock).not.toHaveBeenCalled();
  });

  it("returns 503 when platform OpenRouter key is missing", async () => {
    orKey.mockReturnValueOnce(undefined);
    const res = await POST(post());
    expect(res.status).toBe(503);
    expect(generateTextMock).not.toHaveBeenCalled();
  });

  it("returns 400 on invalid body", async () => {
    const res = await POST(post({ messages: [] }));
    expect(res.status).toBe(400);
  });

  it("rejects conversation that does not end on a user turn", async () => {
    const res = await POST(
      post({
        messages: [
          { role: "user", content: "hi" },
          { role: "assistant", content: "hello" },
        ],
      }),
    );
    expect(res.status).toBe(400);
    expect(generateTextMock).not.toHaveBeenCalled();
  });

  it("ignores unknown help article slugs", async () => {
    await POST(
      post({
        helpArticleSlug: "../../../etc/passwd",
        messages: [{ role: "user", content: "help" }],
      }),
    );
    const call = generateTextMock.mock.calls.at(-1)![0] as { system: string };
    expect(call.system).not.toContain("passwd");
  });

  it("returns grounded reply and never leaks contractor dashboard in system prompt", async () => {
    const res = await POST(post());
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.response).toContain("/portal/help");
    expect(json.sources).toEqual(["client-help"]);

    const call = generateTextMock.mock.calls[0]![0] as { system: string };
    expect(call.system).toMatch(/client portal/i);
    expect(call.system).toContain("Never invent features, URLs on /dashboard/*");
    expect(call.system).toContain("APPROVED HELP CORPUS");
  });

  it("scopes account summary to authenticated client only", async () => {
    authClient.mockResolvedValueOnce({ clientId: "client_1" });
    const p = prisma as unknown as {
      report: { count: ReturnType<typeof vi.fn> };
      reportApproval: { count: ReturnType<typeof vi.fn> };
    };
    p.report.count.mockResolvedValueOnce(2);
    p.reportApproval.count.mockResolvedValueOnce(1);

    await POST(post());

    expect(p.report.count).toHaveBeenCalledWith({
      where: { clientId: "client_1" },
    });
    const call = generateTextMock.mock.calls.at(-1)![0] as { system: string };
    expect(call.system).toContain("Published reports visible");
    expect(call.system).toContain("waiting for your approval");
  });
});