import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest, NextResponse } from "next/server";

vi.mock("next-auth", () => ({ getServerSession: vi.fn(async () => ({ user: { id: "u1", role: "ADMIN" } })) }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));

const verifyAdminFromDb = vi.hoisted(() => vi.fn());
const verifyTenantAdmin = vi.hoisted(() => vi.fn());
vi.mock("@/lib/admin-auth", () => ({ verifyAdminFromDb, verifyTenantAdmin }));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: vi.fn(async () => null) }));
const requireActiveSubscription = vi.hoisted(() => vi.fn());
vi.mock("@/lib/billing/subscription-gate", () => ({ requireActiveSubscription }));

const gatherOfficeFacts = vi.hoisted(() => vi.fn());
vi.mock("@/lib/office-agents/dispatch", async () => {
  class OfficeToolRefusal extends Error {
    constructor(message: string, public readonly status = 403) {
      super(message);
    }
  }
  return { gatherOfficeFacts, OfficeToolRefusal };
});
const answerOfficeQuestion = vi.hoisted(() => vi.fn());
vi.mock("@/lib/office-agents/ask", () => ({ answerOfficeQuestion, MAX_QUESTION_CHARS: 500 }));

import { GET, POST } from "../route";

const forbidden = () => ({ response: NextResponse.json({ error: "Forbidden" }, { status: 403 }) });
const admin = (organizationId: string | null = "org-1") => ({
  user: { id: "u1", role: "ADMIN", organizationId },
});
const params = (agent: string) => ({ params: Promise.resolve({ agent }) });
const get = (agent: string) =>
  GET(new NextRequest(`http://localhost/api/office-agents/${agent}`), params(agent));
const post = (agent: string, body: unknown) =>
  POST(
    new NextRequest(`http://localhost/api/office-agents/${agent}`, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    }),
    params(agent),
  );

beforeEach(() => {
  vi.clearAllMocks();
  verifyAdminFromDb.mockResolvedValue(admin());
  verifyTenantAdmin.mockResolvedValue(admin());
  requireActiveSubscription.mockResolvedValue(null);
  gatherOfficeFacts.mockResolvedValue({ results: [{ tool: "t", facts: {} }], failed: [] });
  answerOfficeQuestion.mockResolvedValue({ answered: false, reason: "no_ai_key", facts: [], unavailable: [] });
});

describe("/api/office-agents/[agent]", () => {
  it("404s an unknown assistant before any auth or data read", async () => {
    const res = await get("finance");
    expect(res.status).toBe(404);
    expect(gatherOfficeFacts).not.toHaveBeenCalled();
  });

  it("gates the owner agent on the firm owner, not any admin", async () => {
    verifyTenantAdmin.mockResolvedValue(forbidden());
    const res = await get("owner");
    expect(res.status).toBe(403);
    expect(verifyTenantAdmin).toHaveBeenCalled();
    expect(gatherOfficeFacts).not.toHaveBeenCalled();
  });

  it("gates the admin agent on a DB-validated admin", async () => {
    verifyAdminFromDb.mockResolvedValue(forbidden());
    const res = await get("admin");
    expect(res.status).toBe(403);
    expect(gatherOfficeFacts).not.toHaveBeenCalled();
  });

  it("builds the tool context from the DB-validated user only", async () => {
    const res = await get("owner");
    expect(res.status).toBe(200);
    expect(gatherOfficeFacts).toHaveBeenCalledWith("owner", {
      userId: "u1",
      organizationId: "org-1",
      session: { user: { id: "u1", role: "ADMIN" } },
    });
  });

  it("refuses an empty or extra-field question", async () => {
    expect((await post("owner", { question: "" })).status).toBe(400);
    expect((await post("owner", { question: "hi", workspaceId: "ws-B" })).status).toBe(400);
    expect(answerOfficeQuestion).not.toHaveBeenCalled();
  });

  it("checks the subscription before any AI call", async () => {
    requireActiveSubscription.mockResolvedValue(NextResponse.json({ error: "lapsed" }, { status: 402 }));
    const res = await post("owner", { question: "What is overdue?" });
    expect(res.status).toBe(402);
    expect(answerOfficeQuestion).not.toHaveBeenCalled();
  });

  it("returns the facts when the business has no AI key", async () => {
    const res = await post("admin", { question: "What is left to set up?" });
    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({ answered: false, reason: "no_ai_key" });
  });
});
