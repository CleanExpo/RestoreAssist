import { describe, it, expect, vi, beforeEach } from "vitest";

const findUnique = vi.fn();
const updateMany = vi.fn();
const decrypt = vi.fn();

vi.mock("../../prisma", () => ({
  prisma: {
    providerConnection: {
      findUnique: (...a: unknown[]) => findUnique(...a),
      updateMany: (...a: unknown[]) => updateMany(...a),
    },
  },
}));
vi.mock("../../credential-vault", () => ({
  encrypt: vi.fn(),
  decrypt: (...a: unknown[]) => decrypt(...a),
}));

import { validateProviderKey, OPERATING_PROVIDERS } from "../provider-connections";

const SID = "AC" + "0123456789abcdef".repeat(2);
const TOKEN = "f".repeat(32);

function stored(payload: Record<string, string>) {
  findUnique.mockResolvedValue({ status: "ACTIVE", encryptedCredentials: "enc" });
  decrypt.mockReturnValue(JSON.stringify(payload));
}

beforeEach(() => {
  findUnique.mockReset();
  updateMany.mockReset();
  decrypt.mockReset();
  vi.unstubAllGlobals();
});

describe("Voice & SMS connections", () => {
  it("are never counted as an AI key", () => {
    expect(OPERATING_PROVIDERS).not.toContain("TWILIO");
    expect(OPERATING_PROVIDERS).not.toContain("ELEVENLABS");
  });

  it("checks a Twilio account by reading it (no message sent)", async () => {
    stored({ apiKey: TOKEN, accountSid: SID, fromNumber: "+61412345678" });
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal("fetch", fetchMock);

    const result = await validateProviderKey("ws_1", "TWILIO");

    expect(result.valid).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${SID}.json`);
    expect(init.method).toBe("GET");
    expect(init.headers.Authorization).toBe(`Basic ${Buffer.from(`${SID}:${TOKEN}`).toString("base64")}`);
  });

  it("marks Twilio failed on 401 without echoing the token", async () => {
    stored({ apiKey: TOKEN, accountSid: SID, fromNumber: "+61412345678" });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 401 }));
    const result = await validateProviderKey("ws_1", "TWILIO");
    expect(result.valid).toBe(false);
    expect(JSON.stringify(result)).not.toContain(TOKEN);
    expect(updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "FAILED" }) }));
  });

  it("checks an ElevenLabs key by listing voices (no characters spent)", async () => {
    stored({ apiKey: "sk_" + "a".repeat(48) });
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal("fetch", fetchMock);
    const result = await validateProviderKey("ws_1", "ELEVENLABS");
    expect(result.valid).toBe(true);
    expect(fetchMock.mock.calls[0][0]).toBe("https://api.elevenlabs.io/v1/voices");
    expect(fetchMock.mock.calls[0][1].method).toBe("GET");
  });
});
