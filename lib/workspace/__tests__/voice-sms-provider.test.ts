import { describe, it, expect, vi, beforeEach } from "vitest";

const findUnique = vi.fn();
const updateMany = vi.fn();
const decrypt = vi.fn();
const findMany = vi.fn();

vi.mock("../../prisma", () => ({
  prisma: {
    providerConnection: {
      findUnique: (...a: unknown[]) => findUnique(...a),
      updateMany: (...a: unknown[]) => updateMany(...a),
      findMany: (...a: unknown[]) => findMany(...a),
    },
  },
}));
vi.mock("../../credential-vault", () => ({
  encrypt: vi.fn(),
  decrypt: (...a: unknown[]) => decrypt(...a),
}));

import { getProviderCredentials, listProviderConnections, validateProviderKey, OPERATING_PROVIDERS } from "../provider-connections";

const SID = "AC" + "0123456789abcdef".repeat(2);
const TOKEN = "f".repeat(32);

/** Twilio answers: the account, then the number lookup. */
const twilioOk = (sms = true, found = true, phoneNumber = "+61412345678", key = "sms") =>
  vi.fn(async (url: string, _init: { method: string; headers: { Authorization: string } }) =>
    url.includes("IncomingPhoneNumbers")
      ? { ok: true, status: 200, json: async () => ({ incoming_phone_numbers: found ? [{ phone_number: phoneNumber, capabilities: { [key]: sms } }] : [] }) }
      : { ok: true, status: 200, json: async () => ({ status: "active" }) },
  );

function stored(payload: Record<string, string>) {
  findUnique.mockResolvedValue({ status: "ACTIVE", encryptedCredentials: "enc" });
  decrypt.mockReturnValue(JSON.stringify(payload));
}

beforeEach(() => {
  findUnique.mockReset();
  updateMany.mockReset().mockResolvedValue({ count: 1 });
  decrypt.mockReset();
  vi.unstubAllGlobals();
});

describe("Voice & SMS connections", () => {
  it("two checks of the same details at once both report the key works", async () => {
    let row = { status: "ACTIVE", encryptedCredentials: "enc", updatedAt: new Date(1) };
    findUnique.mockImplementation(async () => ({ ...row }));
    decrypt.mockReturnValue(JSON.stringify({ apiKey: "sk_" + "a".repeat(48) }));
    // As the database does: only a matching row is written, which moves updatedAt on.
    updateMany.mockImplementation(async ({ where }: { where: Partial<typeof row> }) => {
      if (where.updatedAt && where.updatedAt.getTime() !== row.updatedAt.getTime()) return { count: 0 };
      if (where.encryptedCredentials && where.encryptedCredentials !== row.encryptedCredentials) return { count: 0 };
      row = { ...row, updatedAt: new Date(row.updatedAt.getTime() + 1) };
      return { count: 1 };
    });
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ voices: [] })));
    const both = await Promise.all([validateProviderKey("ws_1", "ELEVENLABS"), validateProviderKey("ws_1", "ELEVENLABS")]);
    expect(both.map((r) => r.valid)).toEqual([true, true]);
  });

  it("are never counted as an AI key", () => {
    expect(OPERATING_PROVIDERS).not.toContain("TWILIO");
    expect(OPERATING_PROVIDERS).not.toContain("ELEVENLABS");
  });

  it.each(["sms", "SMS"])("accepts a number whose capability is spelled %s", async (key) => {
    stored({ apiKey: TOKEN, accountSid: SID, fromNumber: "+61412345678" });
    vi.stubGlobal("fetch", twilioOk(true, true, "+61412345678", key));
    expect((await validateProviderKey("ws_1", "TWILIO")).valid).toBe(true);
  });

  it("checks a Twilio account by reading it (no message sent)", async () => {
    stored({ apiKey: TOKEN, accountSid: SID, fromNumber: "+61412345678" });
    const fetchMock = twilioOk();
    vi.stubGlobal("fetch", fetchMock);

    const result = await validateProviderKey("ws_1", "TWILIO");

    expect(result.valid).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1][0]).toBe(
      `https://api.twilio.com/2010-04-01/Accounts/${SID}/IncomingPhoneNumbers.json?PhoneNumber=%2B61412345678`,
    );
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${SID}.json`);
    expect(init.method).toBe("GET");
    expect(init.headers.Authorization).toBe(`Basic ${Buffer.from(`${SID}:${TOKEN}`).toString("base64")}`);
  });

  it("returns the validation time only for active credentials", async () => {
    stored({ apiKey: TOKEN, accountSid: SID, fromNumber: "+61412345678" });
    const row = { encryptedCredentials: "enc", lastValidatedAt: new Date(1) };
    findUnique.mockResolvedValue({ ...row, status: "ACTIVE" });
    expect(await getProviderCredentials("ws_1", "TWILIO")).toMatchObject({ lastValidatedAt: row.lastValidatedAt });
    expect(findUnique.mock.calls[0][0].select.lastValidatedAt).toBe(true);
    findUnique.mockResolvedValue({ ...row, status: "FAILED" });
    expect(await getProviderCredentials("ws_1", "TWILIO")).toBeNull();
  });

  it.each(["suspended", "closed"])("fails before checking numbers for Twilio status %s", async (status) => {
    stored({ apiKey: TOKEN, accountSid: SID, fromNumber: "+61412345678" });
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ status }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await validateProviderKey("ws_1", "TWILIO");
    expect(result.valid).toBe(false);
    expect(result.errorMessage).toBe(`Your Twilio account isn't active (status: ${status}). Reactivate it in Twilio, then check again.`);
    expect(updateMany.mock.calls[0][0].data.status).toBe("FAILED");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects a partial number match even with SMS enabled", async () => {
    stored({ apiKey: TOKEN, accountSid: SID, fromNumber: "+61412345678" });
    vi.stubGlobal("fetch", twilioOk(true, true, "+614123456789"));
    expect((await validateProviderKey("ws_1", "TWILIO")).valid).toBe(false);
  });

  it("marks Twilio failed on 401 without echoing the token", async () => {
    stored({ apiKey: TOKEN, accountSid: SID, fromNumber: "+61412345678" });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 401 }));
    const result = await validateProviderKey("ws_1", "TWILIO");
    expect(result.valid).toBe(false);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "FAILED" }) }));
  });

  it.each([
    ["an outage", () => vi.fn().mockRejectedValue(new Error("fetch failed"))],
    ["an unreadable account", () => vi.fn().mockResolvedValue(new Response("{"))],
    ["a missing account status", () => vi.fn().mockResolvedValue(Response.json({}))],
    ["a 503", () => vi.fn().mockResolvedValue({ ok: false, status: 503 })],
    ["a rate limit", () => vi.fn().mockResolvedValue({ ok: false, status: 429 })],
  ])("leaves the saved status alone after %s (inconclusive, not a verdict)", async (_n, f) => {
    stored({ apiKey: TOKEN, accountSid: SID, fromNumber: "+61412345678" });
    vi.stubGlobal("fetch", f());
    const result = await validateProviderKey("ws_1", "TWILIO");
    expect(result.valid).toBe(false);
    expect(result.errorMessage).toMatch(/Couldn't reach Twilio/);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("fails when the sending number isn't on the account, or can't send texts", async () => {
    stored({ apiKey: TOKEN, accountSid: SID, fromNumber: "+61412345678" });
    vi.stubGlobal("fetch", twilioOk(true, false));
    expect((await validateProviderKey("ws_1", "TWILIO")).errorMessage).toMatch(/isn't a number on this Twilio account/);
    vi.stubGlobal("fetch", twilioOk(false, true));
    expect((await validateProviderKey("ws_1", "TWILIO")).errorMessage).toMatch(/can't send text messages/);
  });

  it.each([
    [401, { status: "invalid_api_key" }, false, "FAILED"],
    [401, { status: "missing_permissions" }, false, "FAILED"],
    [401, { code: "missing_permissions" }, false, "FAILED"],
    [401, "missing_permissions", false, "FAILED"],
    [403, { status: "missing_permissions" }, false, "FAILED"],
    [403, { code: "missing_permissions" }, false, "FAILED"],
    [403, "missing_permissions", false, "FAILED"],
    [403, undefined, false, "FAILED"],
    [403, { status: "invalid_api_key" }, false, "FAILED"],
  ] as const)("handles ElevenLabs voice listing status %i", async (status, detail, valid, expected) => {
    stored({ apiKey: "sk_" + "a".repeat(48) });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ detail }, { status })));
    const result = await validateProviderKey("ws_1", "ELEVENLABS");
    expect(result.valid).toBe(valid);
    if (JSON.stringify(detail)?.includes("missing_permissions")) {
      // Says what to change, rather than "connected" and then an error listing voices.
      expect(result.errorMessage).toMatch(/can't list your voices.*Voices.*Read/);
    } else if (status === 403) {
      expect(result.errorMessage).toBe("ElevenLabs refused this key. Check it in your ElevenLabs account.");
    }
    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: expected, lastValidatedAt: expect.any(Date) }),
    }));
  });

  it("checks an ElevenLabs key by listing voices (no characters spent)", async () => {
    stored({ apiKey: "sk_" + "a".repeat(48) });
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal("fetch", fetchMock);
    const result = await validateProviderKey("ws_1", "ELEVENLABS");
    expect(result.valid).toBe(true);
    expect(fetchMock.mock.calls[0][0]).toBe("https://api.elevenlabs.io/v2/voices?page_size=1");
    expect(fetchMock.mock.calls[0][1].method).toBe("GET");
  });

  it("rejects a successful check if the details changed or were disabled", async () => {
    stored({ apiKey: TOKEN, accountSid: SID, fromNumber: "+61412345678" });
    vi.stubGlobal("fetch", twilioOk());
    updateMany.mockResolvedValueOnce({ count: 0 });

    expect(await validateProviderKey("ws_1", "TWILIO")).toMatchObject({
      valid: false,
      errorMessage: "Your details changed while we were checking. Check the account again.",
    });
  });

  it("can re-check a FAILED connection, and never revives a disabled one", async () => {
    findUnique.mockResolvedValue({ status: "FAILED", encryptedCredentials: "enc", updatedAt: new Date(1) });
    decrypt.mockReturnValue(JSON.stringify({ apiKey: TOKEN, accountSid: SID, fromNumber: "+61412345678" }));
    vi.stubGlobal("fetch", twilioOk());
    expect((await validateProviderKey("ws_1", "TWILIO")).valid).toBe(true);
    // Written only to the row that was checked, and never to a disabled one.
    expect(updateMany.mock.calls[0][0].where).toMatchObject({ encryptedCredentials: "enc", status: { not: "DISABLED" } });

    findUnique.mockResolvedValue({ status: "DISABLED", encryptedCredentials: "enc", updatedAt: new Date(2) });
    expect((await validateProviderKey("ws_1", "TWILIO")).valid).toBe(false);
  });

  it("never returns any part of a Twilio Auth Token or ElevenLabs key in the summary", async () => {
    const XI = "sk_" + "b".repeat(48);
    findMany.mockResolvedValue([
      { id: "c1", provider: "TWILIO", status: "ACTIVE", encryptedCredentials: "t", createdAt: new Date(), updatedAt: new Date() },
      { id: "c2", provider: "ELEVENLABS", status: "ACTIVE", encryptedCredentials: "x", createdAt: new Date(), updatedAt: new Date() },
    ]);
    decrypt.mockImplementation((enc: string) => JSON.stringify({ apiKey: enc === "t" ? TOKEN : XI }));
    const out = JSON.stringify(await listProviderConnections("ws_1"));
    for (const secret of [TOKEN, XI]) {
      expect(out).not.toContain(secret.slice(0, 10));
      expect(out).not.toContain(secret.slice(-4));
    }
  });
});
