/**
 * RA-8962: step 1 asks the server whether a password is acceptable before the
 * user reaches step 2, so a breach refusal shows beside the password box.
 */
import { describe, expect, it, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";
import { POST } from "../route";

const TOKEN = "a".repeat(48);

const validateCsrf = vi.fn();
const applyRateLimit = vi.fn();
const inviteFindUnique = vi.fn();
const rejectIfBreached = vi.fn();

vi.mock("@/lib/csrf", () => ({
  validateCsrf: (...a: unknown[]) => validateCsrf(...a),
}));
vi.mock("@/lib/rate-limiter", () => ({
  applyRateLimit: (...a: unknown[]) => applyRateLimit(...a),
}));
vi.mock("@/lib/auth/password-breach", () => ({
  rejectIfBreached: (...a: unknown[]) => rejectIfBreached(...a),
}));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    userInvite: { findUnique: (...a: unknown[]) => inviteFindUnique(...a) },
  },
}));

const BREACH_MESSAGE =
  "This password has appeared in 9 known data breaches. Please choose a different one.";

function req(body: unknown, token = TOKEN) {
  return new NextRequest(`http://localhost/api/invites/${token}/check-password`, {
    method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
}
const ctx = (token = TOKEN) => ({ params: Promise.resolve({ token }) });

beforeEach(() => {
  validateCsrf.mockReset().mockReturnValue(null);
  applyRateLimit.mockReset().mockResolvedValue(null);
  inviteFindUnique.mockReset().mockResolvedValue({
    usedAt: null,
    expiresAt: new Date(Date.now() + 86_400_000),
  });
  rejectIfBreached.mockReset().mockResolvedValue(null);
});

describe("POST /api/invites/[token]/check-password", () => {
  it("accepts a long, unbreached password", async () => {
    const res = await POST(req({ password: "a-long-unique-pass-1" }), ctx());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("refuses a breached password with the breach message, naming the password field", async () => {
    rejectIfBreached.mockResolvedValueOnce(BREACH_MESSAGE);
    const res = await POST(req({ password: "a-long-unique-pass-1" }), ctx());
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.code).toBe("VALIDATION");
    expect(body.error.message).toBe(BREACH_MESSAGE);
    expect(body.error.fields).toEqual({ password: BREACH_MESSAGE });
  });

  it("refuses a password under 12 characters without calling the breach service", async () => {
    const res = await POST(req({ password: "short" }), ctx());
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.message).toBe("Password must be at least 12 characters");
    expect(body.error.fields).toEqual({ password: body.error.message });
    expect(rejectIfBreached).not.toHaveBeenCalled();
  });

  it("refuses a malformed body", async () => {
    const res = await POST(req("not json"), ctx());
    expect(res.status).toBe(400);
  });

  it("refuses a token that is not shaped like an invite token", async () => {
    const res = await POST(req({ password: "a-long-unique-pass-1" }, "nope"), ctx("nope"));
    expect(res.status).toBe(404);
    expect(rejectIfBreached).not.toHaveBeenCalled();
  });

  it.each([
    ["unknown", null],
    ["used", { usedAt: new Date(), expiresAt: new Date(Date.now() + 1000) }],
    ["expired", { usedAt: null, expiresAt: new Date(Date.now() - 1000) }],
  ])("is not a free breach-lookup service for an %s invite", async (_n, invite) => {
    inviteFindUnique.mockResolvedValueOnce(invite);
    const res = await POST(req({ password: "a-long-unique-pass-1" }), ctx());
    expect([404, 410]).toContain(res.status);
    expect(rejectIfBreached).not.toHaveBeenCalled();
  });

  it("is rate limited and origin checked", async () => {
    applyRateLimit.mockResolvedValueOnce(Response.json({}, { status: 429 }));
    expect((await POST(req({ password: "x".repeat(14) }), ctx())).status).toBe(429);
    validateCsrf.mockReturnValueOnce(Response.json({}, { status: 403 }));
    expect((await POST(req({ password: "x".repeat(14) }), ctx())).status).toBe(403);
    expect(validateCsrf).toHaveBeenCalledWith(expect.anything(), { requireOrigin: true });
  });
});
