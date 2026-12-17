import { beforeEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({
  requireAddon: vi.fn(),
  getProviderCredentials: vi.fn(),
  requireAddonForResource: vi.fn(),
  active: vi.fn(),
  plan: vi.fn(),
}));
vi.mock("@/lib/entitlements/require-addon", () => ({
  requireAddon: m.requireAddon,
  requireAddonForResource: m.requireAddonForResource,
}));
vi.mock("@/lib/billing/subscription-gate", async (orig) => ({
  ...(await orig<typeof import("@/lib/billing/subscription-gate")>()),
  hasActiveSubscription: m.active,
}));
vi.mock("@/lib/organization-credits", () => ({
  getEffectiveSubscription: vi.fn(),
  getEffectiveSubscriptionForResource: m.plan,
}));
vi.mock("@/lib/workspace/provider-connections", () => ({ getProviderCredentials: m.getProviderCredentials }));

import { parseTwilioDetails, parseVoiceId, toE164 } from "../twilio-credentials";
import { resolveJobTwilio, resolveWorkspaceTwilio, sendWorkspaceSms, TwilioSendError } from "../twilio-client";

const SID = "AC" + "0123456789abcdef".repeat(2);
const TOKEN = "f".repeat(32);

beforeEach(() => {
  vi.clearAllMocks();
  m.active.mockResolvedValue(true);
});

describe("Twilio details", () => {
  it("accepts a real-shaped SID and turns an Australian mobile into international form", () => {
    expect(parseTwilioDetails({ accountSid: ` ${SID} `, fromNumber: "0412 345 678" })).toEqual({
      ok: true,
      value: { accountSid: SID, fromNumber: "+61412345678" },
    });
    expect(parseTwilioDetails({ accountSid: SID, fromNumber: "+64 21 234 5678" })).toMatchObject({
      ok: true,
      value: { fromNumber: "+64212345678" },
    });
  });

  it("refuses a bad SID or a local number it can't place", () => {
    expect(parseTwilioDetails({ accountSid: "SK123", fromNumber: "+61412345678" })).toMatchObject({ ok: false });
    expect(parseTwilioDetails({ accountSid: SID, fromNumber: "9876 5432" })).toMatchObject({ ok: false });
  });

  it("keeps a voice ID optional but checks its shape", () => {
    expect(parseVoiceId("")).toEqual({ ok: true, value: undefined });
    expect(parseVoiceId("21m00Tcm4TlvDq8ikWAM")).toEqual({ ok: true, value: "21m00Tcm4TlvDq8ikWAM" });
    expect(parseVoiceId("not a voice!")).toMatchObject({ ok: false });
  });

  it("leaves numbers already in international form alone", () => {
    expect(toE164("+61 7 3000 0000")).toBe("+61730000000");
  });
});

describe("the business's plan", () => {
  const job = { userId: "owner_1", createdAt: new Date("2026-12-01T00:00:00Z") };

  it.each(["CANCELED", "PAST_DUE", null])("a %s plan sends nothing, even with the add-on still paid", async (status) => {
    m.plan.mockResolvedValue(status && { subscriptionStatus: status, trialEndsAt: null });
    m.requireAddonForResource.mockResolvedValue({ allowed: true, workspaceId: "ws_1" });
    expect(await resolveJobTwilio(job)).toMatchObject({ ok: false, reason: "PLAN_INACTIVE" });
    m.active.mockResolvedValue(false);
    expect(await resolveWorkspaceTwilio("u1")).toMatchObject({ ok: false, reason: "PLAN_INACTIVE" });
    expect(m.getProviderCredentials).not.toHaveBeenCalled();
  });

  it("a current plan goes on to the add-on", async () => {
    m.plan.mockResolvedValue({ subscriptionStatus: "ACTIVE", trialEndsAt: null });
    m.requireAddonForResource.mockResolvedValue({ allowed: false });
    expect(await resolveJobTwilio(job)).toMatchObject({ ok: false, reason: "ADDON_INACTIVE" });
    expect(m.plan).toHaveBeenCalledWith("owner_1", job.createdAt);
  });
});

describe("resolveWorkspaceTwilio", () => {
  it("refuses without the add-on, and never reads the credentials", async () => {
    m.requireAddon.mockResolvedValue({ allowed: false });
    expect(await resolveWorkspaceTwilio("u1")).toMatchObject({ ok: false, reason: "ADDON_INACTIVE" });
    expect(m.getProviderCredentials).not.toHaveBeenCalled();
  });

  it("refuses when the add-on is on but Twilio isn't connected", async () => {
    m.requireAddon.mockResolvedValue({ allowed: true, workspaceId: "ws_1" });
    m.getProviderCredentials.mockResolvedValue(null);
    expect(await resolveWorkspaceTwilio("u1")).toMatchObject({ ok: false, reason: "NOT_CONNECTED" });
  });

  it("returns the workspace's own account from the add-on's workspace", async () => {
    m.requireAddon.mockResolvedValue({ allowed: true, workspaceId: "ws_1" });
    m.getProviderCredentials.mockResolvedValue({ lastValidatedAt: new Date(), apiKey: TOKEN, accountSid: SID, fromNumber: "+61412345678" });
    expect(await resolveWorkspaceTwilio("u1")).toEqual({
      ok: true,
      twilio: { workspaceId: "ws_1", accountSid: SID, authToken: TOKEN, fromNumber: "+61412345678" },
    });
    expect(m.getProviderCredentials).toHaveBeenCalledWith("ws_1", "TWILIO");
  });
});

describe("sendWorkspaceSms", () => {
  beforeEach(() => {
    m.requireAddon.mockResolvedValue({ allowed: true, workspaceId: "ws_1" });
    m.getProviderCredentials.mockResolvedValue({ lastValidatedAt: new Date(), apiKey: TOKEN, accountSid: SID, fromNumber: "+61400000000" });
  });
  const sendTwilioSms = async (_t: unknown, msg: { to: string; body: string }, f: typeof fetch) => {
    const r = await sendWorkspaceSms("u1", msg, f);
    if (!r.ok) throw new Error(r.reason);
    return { sid: r.sid, status: r.status };
  };
  const twilio = null;

  it("blocks newly saved details until the account check passes", async () => {
    m.getProviderCredentials.mockResolvedValue({ apiKey: TOKEN, accountSid: SID, fromNumber: "+61400000000", lastValidatedAt: null });
    const fetchImpl = vi.fn();
    expect(await sendWorkspaceSms("u1", { to: "0412345678", body: "Hi" }, fetchImpl)).toEqual({
      ok: false,
      reason: "NOT_CONNECTED",
      message: "Connect your Twilio account in Settings → AI Providers and click 'Check account' before texts can be sent.",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("sends nothing without the add-on", async () => {
    m.requireAddon.mockResolvedValue({ allowed: false });
    const fetchImpl = vi.fn();
    expect(await sendWorkspaceSms("u1", { to: "0412345678", body: "Hi" }, fetchImpl as unknown as typeof fetch)).toMatchObject({
      ok: false,
      reason: "ADDON_INACTIVE",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("posts to the client's own account with their number", async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ sid: "SM1", status: "queued" }), { status: 201 }));
    const res = await sendTwilioSms(twilio, { to: "0412 345 678", body: "Your technician is on the way." }, fetchImpl as unknown as typeof fetch);
    expect(res).toEqual({ sid: "SM1", status: "queued" });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${SID}/Messages.json`);
    const form = new URLSearchParams(init.body as string);
    expect(form.get("To")).toBe("+61412345678");
    expect(form.get("From")).toBe("+61400000000");
    expect((init.headers as Record<string, string>).Authorization).toBe(
      `Basic ${Buffer.from(`${SID}:${TOKEN}`).toString("base64")}`,
    );
  });

  it("explains a refusal without exposing the Auth Token", async () => {
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ code: 21211, message: "Invalid 'To' Phone Number" }), { status: 400 }),
    );
    const err = await sendTwilioSms(twilio, { to: "+61412345678", body: "Hi" }, fetchImpl as unknown as typeof fetch).catch((e) => e);
    expect(err).toBeInstanceOf(TwilioSendError);
    expect(err).toMatchObject({ status: 400, code: 21211 });
    expect(String(err.message)).not.toContain(TOKEN);
  });

  it("sends nothing for an empty message, an overlong one or a bad number", async () => {
    const fetchImpl = vi.fn();
    for (const msg of [
      { to: "+61412345678", body: "  " },
      { to: "+61412345678", body: "x".repeat(1601) },
      { to: "12", body: "Hi" },
    ]) {
      await expect(sendTwilioSms(twilio, msg, fetchImpl as unknown as typeof fetch)).rejects.toBeInstanceOf(TwilioSendError);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
