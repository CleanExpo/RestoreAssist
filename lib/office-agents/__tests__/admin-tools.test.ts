import { describe, it, expect, vi, beforeEach } from "vitest";

const prismaMock = vi.hoisted(() => ({
  workspace: { findFirst: vi.fn() },
  workspaceMember: { groupBy: vi.fn() },
}));
vi.mock("@/lib/prisma", () => ({ prisma: prismaMock }));

const checks = vi.hoisted(() => ({
  businessProfileCheck: vi.fn(),
  brandingCheck: vi.fn(),
  pricingCheck: vi.fn(),
}));
vi.mock("@/lib/setup/checks", () => checks);

const listConfiguredAiConnections = vi.hoisted(() => vi.fn());
vi.mock("@/lib/services/integrations/ai-connections", () => ({ listConfiguredAiConnections }));
const selectOAuthIntegration = vi.hoisted(() => vi.fn());
vi.mock("@/lib/services/integrations/select-oauth", () => ({ selectOAuthIntegration }));
const getOrganizationOwner = vi.hoisted(() => vi.fn());
vi.mock("@/lib/organization-credits", () => ({ getOrganizationOwner }));
const hasActiveSubscription = vi.hoisted(() => vi.fn());
vi.mock("@/lib/billing/subscription-gate", () => ({ hasActiveSubscription }));
const resolveTotalsReach = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth/assert-tenancy", () => ({ resolveTotalsReach }));

import { dispatchOfficeTool, gatherOfficeFacts, ADMIN_TOOL_NAMES } from "../dispatch";
import { ADMIN_LINKS } from "../admin-tools";
import type { OfficeToolContext } from "../types";

function ctx(over: Partial<OfficeToolContext> = {}): OfficeToolContext {
  return {
    userId: "admin-A",
    organizationId: "org-A",
    session: { user: { id: "admin-A", role: "ADMIN" } },
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  getOrganizationOwner.mockResolvedValue("owner-A");
  checks.businessProfileCheck.mockResolvedValue({ capability: "business_profile", label: "Business profile complete", status: "green" });
  checks.brandingCheck.mockResolvedValue({ capability: "branding", label: "Branding set", status: "yellow", note: "No logo or primary colour set" });
  checks.pricingCheck.mockResolvedValue({ capability: "pricing", label: "Pricing config", status: "red", note: "Set labour rates and admin fee" });
  listConfiguredAiConnections.mockResolvedValue({ workspaceId: "ws-A", connections: [] });
  selectOAuthIntegration.mockResolvedValue({ ok: false, reason: "NOT_FOUND" });
  hasActiveSubscription.mockResolvedValue(true);
  prismaMock.workspace.findFirst.mockResolvedValue({
    id: "ws-A",
    stripeConnectAccountId: null,
    stripeConnectChargesEnabled: false,
    stripeConnectDetailsSubmitted: false,
  });
  prismaMock.workspaceMember.groupBy.mockResolvedValue([
    { status: "ACTIVE", _count: { _all: 3 } },
    { status: "INVITED", _count: { _all: 1 } },
  ]);
});

const facts = async (name: string, c = ctx()) =>
  (await dispatchOfficeTool("admin", name, {}, c)).facts as Record<string, any>;

describe("admin tools", () => {
  it("reads the activation checks for the caller's own organisation, with the page to fix each", async () => {
    const f = await facts("get_setup_checklist");
    expect(checks.pricingCheck).toHaveBeenCalledWith("org-A");
    expect(f.items).toEqual([
      { key: "business_profile", label: "Business profile complete", status: "done", href: ADMIN_LINKS.settings },
      { key: "branding", label: "Branding set", status: "attention", next: "No logo or primary colour set", href: ADMIN_LINKS.settings },
      { key: "pricing", label: "Pricing config", status: "missing", next: "Set labour rates and admin fee", href: ADMIN_LINKS.pricing },
    ]);
  });

  it("sends an admin with no organisation to setup instead of reading anyone's", async () => {
    const f = await facts("get_setup_checklist", ctx({ organizationId: null }));
    expect(f.items[0]).toMatchObject({ status: "missing", href: ADMIN_LINKS.setup });
    expect(checks.businessProfileCheck).not.toHaveBeenCalled();
  });

  it("reports a missing AI key and names the providers, without any key material", async () => {
    const f = await facts("get_ai_key_status");
    expect(listConfiguredAiConnections).toHaveBeenCalledWith("owner-A");
    expect(f.item).toMatchObject({ status: "missing", href: ADMIN_LINKS.aiProviders });
    expect(f.item.next).toMatch(/Anthropic, Google Gemini or OpenRouter/);
  });

  it("reports an active AI key as done", async () => {
    listConfiguredAiConnections.mockResolvedValue({
      workspaceId: "ws-A",
      connections: [{ provider: "GOOGLE", status: "ACTIVE", lastValidatedAt: null }],
    });
    const f = await facts("get_ai_key_status");
    expect(f.item.status).toBe("done");
    expect(JSON.stringify(f)).not.toMatch(/apiKey|encrypted/i);
  });

  it("checks accounting readiness from the database for the tenant owner", async () => {
    selectOAuthIntegration.mockImplementation(async ({ provider }: { provider: string }) =>
      provider === "XERO" ? { ok: false, reason: "NOT_READY" } : { ok: false, reason: "NOT_FOUND" },
    );
    const f = await facts("get_accounting_connection");
    for (const call of selectOAuthIntegration.mock.calls) {
      expect(call[0]).toMatchObject({ userId: "owner-A", requireReady: true });
    }
    expect(f.item).toMatchObject({ status: "attention", next: "XERO needs reconnecting." });
  });

  it("reports card payments and subscription, and names the licence gap", async () => {
    hasActiveSubscription.mockResolvedValue(false);
    const r = await dispatchOfficeTool("admin", "get_payments_setup", {}, ctx());
    const items = (r.facts as any).items;
    expect(prismaMock.workspace.findFirst.mock.calls[0][0].where).toEqual({ ownerId: "owner-A", status: "READY" });
    expect(items[0]).toMatchObject({ key: "stripe_connect", status: "missing" });
    expect(items[1]).toMatchObject({ key: "subscription", status: "missing", next: "Billing has lapsed. Update your subscription." });
    expect(r.gaps?.join(" ")).toMatch(/licence/);
  });

  it("counts seats in the caller's own workspace only", async () => {
    const f = await facts("get_team_seats");
    expect(prismaMock.workspaceMember.groupBy.mock.calls[0][0].where).toEqual({ workspaceId: "ws-A" });
    expect(f).toMatchObject({ active: 3, invited: 1 });
  });

  it("runs every admin tool, and none of the owner tools", async () => {
    const { results, failed } = await gatherOfficeFacts("admin", ctx());
    expect(failed).toEqual([]);
    expect(results.map((r) => r.tool).sort()).toEqual([...ADMIN_TOOL_NAMES].sort());
    expect(resolveTotalsReach).not.toHaveBeenCalled();
  });

  it("refuses arguments: the scope comes from the signed-in admin", async () => {
    await expect(
      dispatchOfficeTool("admin", "get_setup_checklist", { organizationId: "org-B" }, ctx()),
    ).rejects.toMatchObject({ status: 400 });
    expect(checks.businessProfileCheck).not.toHaveBeenCalled();
  });
});
