import { describe, it, expect, vi, beforeEach } from "vitest";

const gatherOfficeFacts = vi.hoisted(() => vi.fn());
vi.mock("../dispatch", () => ({ gatherOfficeFacts }));
const resolveWorkspaceRouterConfig = vi.hoisted(() => vi.fn());
const workspaceByokDispatch = vi.hoisted(() => vi.fn());
vi.mock("@/lib/ai/workspace-byok-dispatch", () => ({ resolveWorkspaceRouterConfig, workspaceByokDispatch }));
const listConfiguredAiConnections = vi.hoisted(() => vi.fn());
vi.mock("@/lib/services/integrations/ai-connections", () => ({ listConfiguredAiConnections }));
vi.mock("@/lib/organization-credits", () => ({ getOrganizationOwner: vi.fn(async () => "owner-A") }));

import { answerOfficeQuestion, buildOfficeSystemPrompt, buildOfficeUserPrompt } from "../ask";

const ctx = { userId: "u1", organizationId: "org-A", session: { user: { id: "u1", role: "ADMIN" } } };
const facts = [{ tool: "get_unpaid_invoices", facts: { overdue: [{ currency: "AUD", count: 2, amountDue: 550 }] } }];

beforeEach(() => {
  vi.clearAllMocks();
  gatherOfficeFacts.mockResolvedValue({ results: facts, failed: ["get_week_revenue"] });
  listConfiguredAiConnections.mockResolvedValue({ workspaceId: "ws-A", connections: [] });
});

describe("answerOfficeQuestion", () => {
  it("returns the facts without an AI call when the business has no AI key", async () => {
    resolveWorkspaceRouterConfig.mockResolvedValue(null);
    const r = await answerOfficeQuestion("owner", "What is overdue?", ctx);
    expect(r).toEqual({ answered: false, reason: "no_ai_key", facts, unavailable: ["get_week_revenue"] });
    expect(workspaceByokDispatch).not.toHaveBeenCalled();
  });

  it("answers on the business's own key, from the gathered facts only", async () => {
    resolveWorkspaceRouterConfig.mockResolvedValue({ byokModel: "gemini-3.1-flash", byokApiKey: "x" });
    workspaceByokDispatch.mockResolvedValue({ text: "Two invoices are overdue.", model: "gemini-3.1-flash" });
    const r = await answerOfficeQuestion("owner", "What is overdue?", ctx);
    expect(resolveWorkspaceRouterConfig).toHaveBeenCalledWith("ws-A");
    const req = workspaceByokDispatch.mock.calls[0][0];
    expect(req).toMatchObject({ workspaceId: "ws-A", model: "gemini-3.1-flash", taskType: "workflow_automation" });
    expect(req).not.toHaveProperty("apiKey");
    expect(req.userPrompt).toContain('"amountDue":550');
    expect(req.userPrompt).toContain("do not guess these): get_week_revenue");
    expect(r).toMatchObject({ answered: true, answer: "Two invoices are overdue." });
  });
});

describe("prompts", () => {
  it("tells the model to answer only from facts and never invent", () => {
    for (const agent of ["admin", "owner"] as const) {
      const p = buildOfficeSystemPrompt(agent);
      expect(p).toMatch(/only from the FACTS/);
      expect(p).toMatch(/Never invent/);
      expect(p).not.toMatch(/IICRC|S500/);
    }
  });

  it("puts the question and facts in the user prompt", () => {
    const p = buildOfficeUserPrompt("Q?", facts, []);
    expect(p).toMatch(/^QUESTION: Q\?/);
    expect(p).not.toMatch(/UNAVAILABLE/);
  });
});
