import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

// Voice & SMS add-on: a workspace saves its OWN Twilio account and ElevenLabs
// key here. The details are checked before anything is stored.

const getServerSession = vi.fn();
const ensureWorkspaceForUser = vi.fn();
const checkPaymentGate = vi.fn();
const hasPermission = vi.fn();
const upsertProviderConnection = vi.fn();
const validateProviderKey = vi.fn();
const findFirst = vi.fn();

vi.mock("next-auth", () => ({
  getServerSession: (...a: unknown[]) => getServerSession(...a),
}));
vi.mock("@/lib/ai-provider", () => ({ getEffectiveUserIdForIntegrations: async (id: string) => id }));
vi.mock("@/lib/services/integrations/ai-connections", () => ({ listConfiguredAiConnections: vi.fn() }));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/workspace/provision", () => ({
  ensureWorkspaceForUser: (...a: unknown[]) => ensureWorkspaceForUser(...a),
}));
vi.mock("@/lib/workspace/payment-gate", () => ({
  checkPaymentGate: (...a: unknown[]) => checkPaymentGate(...a),
}));
vi.mock("@/lib/workspace/permissions", () => ({
  hasPermission: (...a: unknown[]) => hasPermission(...a),
}));
vi.mock("@/lib/workspace/provider-connections", () => ({
  listProviderConnections: vi.fn(),
  upsertProviderConnection: (...a: unknown[]) => upsertProviderConnection(...a),
  disableProviderConnection: vi.fn(),
  validateProviderKey: (...a: unknown[]) => validateProviderKey(...a),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: { workspaceMember: { findFirst: (...a: unknown[]) => findFirst(...a) } },
}));
// Run the handler body directly rather than through the idempotency wrapper.
vi.mock("@/lib/idempotency", () => ({
  withIdempotency: async (
    req: { text: () => Promise<string> },
    _userId: string,
    fn: (raw: string) => Promise<unknown>,
  ) => fn(await req.text()),
}));

import { POST } from "../route";


function post(body: unknown) {
  return new NextRequest("http://localhost/api/workspace/provider-connections", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  getServerSession.mockResolvedValue({ user: { id: "u1" } });
  ensureWorkspaceForUser.mockResolvedValue(undefined);
  checkPaymentGate.mockResolvedValue({
    allowed: true,
    workspace: { id: "w1", ownerId: "u1", name: "W" },
  });
  hasPermission.mockResolvedValue(true);
  findFirst.mockResolvedValue({ id: "m1" });
  upsertProviderConnection.mockResolvedValue({ id: "c1" });
});

const SID = "AC" + "0123456789abcdef".repeat(2);
const TOKEN = "f".repeat(32);

describe("POST /api/workspace/provider-connections — Twilio", () => {
  it("stores the Auth Token with the Account SID and the number in international form", async () => {
    const res = await POST(post({ provider: "TWILIO", apiKey: TOKEN, accountSid: SID, fromNumber: "0412 345 678" }));
    expect(res.status).toBe(200);
    expect(upsertProviderConnection).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "w1",
        provider: "TWILIO",
        plaintextApiKey: TOKEN,
        accountSid: SID,
        fromNumber: "+61412345678",
      }),
    );
  });

  it("refuses and stores nothing without a valid SID or number", async () => {
    for (const body of [
      { provider: "TWILIO", apiKey: TOKEN, fromNumber: "+61412345678" },
      { provider: "TWILIO", apiKey: TOKEN, accountSid: SID, fromNumber: "12" },
    ]) {
      const res = await POST(post(body));
      expect(res.status).toBe(400);
    }
    expect(upsertProviderConnection).not.toHaveBeenCalled();
  });
});

describe("POST /api/workspace/provider-connections — ElevenLabs", () => {
  const XI = "sk_" + "a".repeat(48);

  it("saves the key with an optional Voice ID", async () => {
    const res = await POST(post({ provider: "ELEVENLABS", apiKey: XI, voiceId: "21m00Tcm4TlvDq8ikWAM" }));
    expect(res.status).toBe(200);
    expect(upsertProviderConnection).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "ELEVENLABS", voiceId: "21m00Tcm4TlvDq8ikWAM", accountSid: undefined }),
    );
  });

  it("refuses a malformed Voice ID", async () => {
    const res = await POST(post({ provider: "ELEVENLABS", apiKey: XI, voiceId: "bad id!" }));
    expect(res.status).toBe(400);
    expect(upsertProviderConnection).not.toHaveBeenCalled();
  });

  it("does not attach Twilio fields to another provider", async () => {
    await POST(post({ provider: "ELEVENLABS", apiKey: XI, accountSid: SID, fromNumber: "+61412345678" }));
    expect(upsertProviderConnection).toHaveBeenCalledWith(
      expect.objectContaining({ accountSid: undefined, fromNumber: undefined }),
    );
  });
});
