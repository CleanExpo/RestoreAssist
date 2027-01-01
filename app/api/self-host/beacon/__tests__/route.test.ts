import { NextRequest, NextResponse } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { licenceSigner } from "@/lib/self-host/__tests__/licence-fixture";

const { upsert, applyRateLimit, key } = vi.hoisted(() => ({
  upsert: vi.fn(),
  applyRateLimit: vi.fn(),
  key: { pem: "" },
}));
vi.mock("@/lib/prisma", () => ({ prisma: { selfHostedCopy: { upsert } } }));
vi.mock("@/lib/rate-limiter", () => ({ applyRateLimit }));
vi.mock("@/lib/licence/licence", async (original) => {
  const actual = await original<typeof import("@/lib/licence/licence")>();
  return {
    ...actual,
    get LICENCE_PUBLIC_KEY_PEM() {
      return key.pem;
    },
  };
});

import { POST } from "../route";

const signer = licenceSigner();
const report = (over: Record<string, unknown> = {}) => ({
  licence: signer.issue(),
  version: "abc123",
  healthy: true,
  ...over,
});
const post = (body: unknown) =>
  POST(
    new NextRequest("https://restoreassist.app/api/self-host/beacon", {
      method: "POST",
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );

let logs: ReturnType<typeof vi.spyOn>[];
beforeEach(() => {
  key.pem = signer.publicKeyPem;
  upsert.mockReset().mockResolvedValue({});
  applyRateLimit.mockReset().mockResolvedValue(null);
  vi.stubEnv("SELF_HOSTED", "");
  logs = (["log", "info", "warn", "error"] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation(() => {}),
  );
});
afterEach(() => {
  expect(JSON.stringify(logs.map((l) => l.mock.calls))).not.toContain("RA1.");
  expect(JSON.stringify(upsert.mock.calls)).not.toContain("RA1.");
  expect(JSON.stringify(applyRateLimit.mock.calls.map((c) => c[1]))).not.toContain("RA1.");
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("POST /api/self-host/beacon", () => {
  it("records licence id, version, health and the time, and nothing else", async () => {
    expect((await post(report({ healthy: false }))).status).toBe(204);
    const row = { version: "abc123", healthy: false, lastSeenAt: expect.any(Date) };
    expect(upsert).toHaveBeenCalledWith({
      where: { licenceId: "lic_test_1" },
      create: { licenceId: "lic_test_1", ...row },
      update: row,
      select: { licenceId: true },
    });
  });

  it("accepts an expired licence, including one past its grace period", async () => {
    const licence = signer.issue({ expiresAt: "2020-01-01T00:00:00.000Z" });
    expect((await post(report({ licence }))).status).toBe(204);
    expect(upsert).toHaveBeenCalledTimes(1);
  });

  it("refuses everything while the licence key is empty, as shipped", async () => {
    const shipped = await vi.importActual<typeof import("@/lib/licence/licence")>(
      "@/lib/licence/licence",
    );
    key.pem = shipped.LICENCE_PUBLIC_KEY_PEM;
    expect((await post(report())).status).toBe(403);
    expect(upsert).not.toHaveBeenCalled();
  });

  it("refuses a licence signed by another key, altered, or not a licence", async () => {
    const other = licenceSigner().issue();
    const [prefix, , signature] = signer.issue().split(".");
    const altered = Buffer.from('{"licenceId":"lic_other"}').toString("base64url");
    for (const licence of [other, `${prefix}.${altered}.${signature}`, "nonsense"]) {
      expect((await post(report({ licence }))).status).toBe(403);
    }
    expect(upsert).not.toHaveBeenCalled();
  });

  it.each([
    ["an extra field", () => report({ jobs: 12 })],
    ["a missing field", () => ({ licence: signer.issue(), version: "abc123" })],
    ["health that is not yes or no", () => report({ healthy: "database is down" })],
    ["free text as the version", () => report({ version: "Jane at Example" })],
    ["a very long version", () => report({ version: "a".repeat(65) })],
    ["a list", () => [report()]],
    ["text that is not JSON", () => "not json"],
    ["nothing", () => ""],
  ])("refuses %s", async (_name, body) => {
    expect((await post(body())).status).toBe(400);
    expect(upsert).not.toHaveBeenCalled();
  });

  it("refuses an oversized report", async () => {
    expect((await post(report({ licence: "x".repeat(20_000) }))).status).toBe(413);
    expect(upsert).not.toHaveBeenCalled();
  });

  it("is limited by address before it reads anything, then by licence", async () => {
    await post(report());
    expect(applyRateLimit.mock.calls.map((c) => c[1])).toEqual([
      expect.objectContaining({ prefix: "self-host-beacon-ip" }),
      expect.objectContaining({ prefix: "self-host-beacon-licence", key: "lic_test_1" }),
    ]);

    upsert.mockClear();
    applyRateLimit.mockResolvedValue(NextResponse.json({}, { status: 429 }));
    expect((await post("not json")).status).toBe(429);
    applyRateLimit.mockResolvedValueOnce(null);
    expect((await post(report())).status).toBe(429);
    expect(upsert).not.toHaveBeenCalled();
  });

  it("answers a storage failure without detail", async () => {
    upsert.mockRejectedValue(new Error("connection string here"));
    const response = await post(report());
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("connection string");
  });

  it("does not exist on a client's own copy", async () => {
    vi.stubEnv("SELF_HOSTED", "true");
    expect((await post(report())).status).toBe(404);
    expect(upsert).not.toHaveBeenCalled();
  });
});
