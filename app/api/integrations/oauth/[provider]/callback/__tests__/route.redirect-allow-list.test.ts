/**
 * RA-8968: nothing from the request or from an exception reaches the address the
 * callback redirects to. Every value is picked from a fixed list.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  validateOAuthState: vi.fn(),
  select: vi.fn(),
  devMode: vi.fn(),
}));

vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit: vi.fn(async () => null) }));
vi.mock("@/lib/prisma", () => ({ prisma: { integration: { update: vi.fn() } } }));
vi.mock("@/lib/services/integrations/select-oauth", () => ({
  selectOAuthIntegration: mocks.select,
}));
vi.mock("@/lib/integrations/oauth-handler", () => ({
  validateOAuthState: mocks.validateOAuthState,
  storeTokens: vi.fn(),
  PROVIDER_CONFIG: { XERO: { name: "Xero" } },
}));
vi.mock("@/lib/integrations", () => ({ createClientForIntegration: vi.fn() }));
vi.mock("@/lib/integrations/dev-mode", () => ({ isIntegrationDevMode: mocks.devMode }));
vi.mock("@/lib/analytics/track", () => ({
  track: vi.fn(async () => {}),
  isFirstTime: vi.fn(async () => false),
}));

import { GET } from "../route";

const MARKER = "marker-DO-NOT-COPY";

async function redirectFor(segment: string, query: Record<string, string>) {
  const url = new URL("https://app.test/api/integrations/oauth/x/callback");
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  const res = await GET(new NextRequest(url), {
    params: Promise.resolve({ provider: segment }),
  });
  const location = res.headers.get("location") as string;
  const target = new URL(location);
  return {
    location,
    path: target.pathname,
    hash: target.hash,
    query: Object.fromEntries(target.searchParams.entries()),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.devMode.mockReturnValue(false);
});

describe("OAuth callback redirect allow-list", () => {
  it.each([
    ["an unknown provider error", MARKER, "provider_error"],
    ["a refusal by the user", "access_denied", "provider_denied"],
    ["a provider outage", "temporarily_unavailable", "provider_unavailable"],
    ["an object property name", "constructor", "provider_error"],
  ])("maps %s to a fixed code and drops the description", async (_name, error, code) => {
    const r = await redirectFor("xero", { error, error_description: MARKER });
    expect(r.path).toBe("/dashboard/integrations");
    expect(r.query).toEqual({ error: code, provider: "xero" });
    expect(r.location).not.toContain(MARKER);
  });

  it("copies nothing from an unknown provider segment", async () => {
    const r = await redirectFor(`${MARKER}&success=connected#frag`, {});
    expect(r.query).toEqual({ error: "invalid_provider" });
    expect(r.hash).toBe("");
    expect(r.location).not.toContain(MARKER);
  });

  it("names a missing code with a code", async () => {
    const r = await redirectFor("xero", {});
    expect(r.query).toEqual({ error: "missing_code_or_state", provider: "xero" });
  });

  it("sends only a code when something throws", async () => {
    mocks.validateOAuthState.mockRejectedValue(new Error(`secret=${MARKER}`));
    const r = await redirectFor("xero", { code: "c", state: "s" });
    expect(r.query).toEqual({ error: "unknown", provider: "xero" });
    expect(r.location).not.toContain(MARKER);
  });

  it("reports success with codes, not a sentence", async () => {
    mocks.devMode.mockReturnValue(true);
    mocks.validateOAuthState.mockResolvedValue({ provider: "XERO", userId: "u1" });
    mocks.select.mockResolvedValue({ ok: true, data: { id: "i1" } });
    const r = await redirectFor("xero", { code: "mock-auth-code", state: "s" });
    expect(r.query).toEqual({ success: "connected_dev", provider: "xero" });
  });
});
