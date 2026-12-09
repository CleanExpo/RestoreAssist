/**
 * RA-6966 — POST /api/auth/2fa/setup behavioural tests.
 *
 * Mocks only session/prisma/csrf/rate-limiter. The real
 * @/lib/auth/two-factor.generateSecret runs unmocked, so the response
 * actually contains a valid otpauth:// URL + QR data URI for the sealed
 * secret, not a stubbed placeholder.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const getServerSession = vi.fn();
const userFindUnique = vi.fn();
const userUpdate = vi.fn();
const applyRateLimit = vi.fn();

vi.mock("next-auth", () => ({
  getServerSession: (...args: unknown[]) => getServerSession(...args),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/csrf", () => ({ validateCsrf: vi.fn(() => null) }));
vi.mock("@/lib/rate-limiter", () => ({
  applyRateLimit: (...args: unknown[]) => applyRateLimit(...args),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    user: {
      findUnique: (...args: unknown[]) => userFindUnique(...args),
      update: (...args: unknown[]) => userUpdate(...args),
      updateMany: (...args: unknown[]) => userUpdate(...args),
    },
  },
}));

import { POST } from "../route";
import crypto from "crypto";
import { openPendingSecret } from "@/lib/auth/two-factor-pending";

// The setup route seals the secret (M3); the vault needs a key.
process.env.CREDENTIAL_ENCRYPTION_KEY = crypto.randomBytes(32).toString("hex");

function makeRequest() {
  return new NextRequest("http://localhost/api/auth/2fa/setup", {
    method: "POST",
  });
}

beforeEach(() => {
  getServerSession.mockReset();
  userFindUnique.mockReset();
  userUpdate.mockReset();
  applyRateLimit.mockReset();
  applyRateLimit.mockResolvedValue(null);

  getServerSession.mockResolvedValue({ user: { id: "u1" } });
  userUpdate.mockResolvedValue({});
});

describe("POST /api/auth/2fa/setup", () => {
  it("401 when there is no session", async () => {
    getServerSession.mockResolvedValue(null);

    const res = await POST(makeRequest());

    expect(res.status).toBe(401);
    expect(userFindUnique).not.toHaveBeenCalled();
  });

  it("404 when the session user no longer exists", async () => {
    userFindUnique.mockResolvedValue(null);

    const res = await POST(makeRequest());

    expect(res.status).toBe(404);
  });

  it("generates a real TOTP secret, persists nothing, and returns otpauthUrl/qrDataUrl/manualEntryKey", async () => {
    userFindUnique.mockResolvedValue({
      id: "u1",
      email: "tech@example.com",
      password: "hash",
      twoFactorEnabled: false,
    });

    const res = await POST(makeRequest());
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(typeof json.manualEntryKey).toBe("string");
    expect(json.manualEntryKey.length).toBeGreaterThan(0);
    expect(json.otpauthUrl).toMatch(/^otpauth:\/\/totp\//);
    expect(json.otpauthUrl).toContain(json.manualEntryKey);
    expect(json.qrDataUrl).toMatch(/^data:image\/png;base64,/);

    // RA-8776: nothing is written here. The key travels sealed, and opens to
    // the manual-entry key the user scanned. (What /enable then stores is
    // asserted in the enable tests.)
    expect(userUpdate).not.toHaveBeenCalled();
    expect(json.pending).not.toContain(json.manualEntryKey);
    expect(openPendingSecret("u1", json.pending)).toEqual({
      ok: true,
      secretBase32: json.manualEntryKey,
    });
  });

  it.each([[null], [""]])(
    "RA-8813: 409, no key and no write when the account has no password (%j)",
    async (password) => {
      userFindUnique.mockResolvedValue({
        id: "u1",
        email: "tech@example.com",
        password,
        twoFactorEnabled: false,
      });

      const res = await POST(makeRequest());
      const json = await res.json();

      expect(res.status).toBe(409);
      expect(json.manualEntryKey).toBeUndefined();
      expect(json.pending).toBeUndefined();
      expect(userUpdate).not.toHaveBeenCalled();
    },
  );
});
