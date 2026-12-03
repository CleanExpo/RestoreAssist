import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const generateTextMock = vi.fn(async () => ({
  text: "Open /dashboard/integrations to connect Zoho.",
}));
vi.mock("ai", () => ({
  generateText: (args: unknown) => generateTextMock(args),
}));

vi.mock("next-auth", () => ({ getServerSession: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/ai/openrouter", () => ({
  createMargotModel: () => ({ id: "margot" }),
  getOpenRouterApiKey: vi.fn(() => "platform-key"),
}));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: vi.fn() }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: { findUnique: vi.fn() },
    integration: { findMany: vi.fn(async () => []) },
    inspection: { count: vi.fn(async () => 0) },
  },
}));

import { getServerSession } from "next-auth";
import { getOpenRouterApiKey } from "@/lib/ai/openrouter";
import { applyRateLimit } from "@/lib/rate-limiter";
import { prisma } from "@/lib/prisma";
import { POST } from "../route";

const session = getServerSession as unknown as ReturnType<typeof vi.fn>;
const rateLimit = applyRateLimit as unknown as ReturnType<typeof vi.fn>;
const orKey = getOpenRouterApiKey as unknown as ReturnType<typeof vi.fn>;
const p = prisma as unknown as {
  user: { findUnique: ReturnType<typeof vi.fn> };
};

function post(
  body: unknown = {
    messages: [{ role: "user", content: "How do I connect Zoho?" }],
    pageContext: "dashboard.integrations",
  },
) {
  return new Request("https://restoreassist.app/api/concierge/contractor/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }) as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.CONTRACTOR_CONCIERGE_ENABLED = "true";
  session.mockResolvedValue({ user: { id: "user_1" } });
  rateLimit.mockResolvedValue(null);
  orKey.mockReturnValue("platform-key");
  p.user.findUnique.mockResolvedValue({
    organizationId: "org_a",
    organization: { name: "Kalach DRC" },
  });
});

afterEach(() => {
  delete process.env.CONTRACTOR_CONCIERGE_ENABLED;
});

describe("POST /api/concierge/contractor/chat", () => {
  it("returns 404 when disabled", async () => {
    process.env.CONTRACTOR_CONCIERGE_ENABLED = "false";
    expect((await POST(post())).status).toBe(404);
  });

  it("returns 401 without session", async () => {
    session.mockResolvedValueOnce(null);
    expect((await POST(post())).status).toBe(401);
  });

  it("grounds on pilot corpus and org scope", async () => {
    const res = await POST(post());
    expect(res.status).toBe(200);
    const call = generateTextMock.mock.calls[0]![0] as { system: string };
    expect(call.system).toContain("APPROVED PILOT CORPUS");
    expect(call.system).toContain("Kalach DRC");
    expect(call.system).not.toContain("/portal/login");
  });
});