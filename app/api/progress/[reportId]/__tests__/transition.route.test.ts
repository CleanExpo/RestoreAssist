import { describe, it, expect, beforeEach, vi } from "vitest";
import { NextRequest } from "next/server";

// STORM T5 — claim state-machine transition (Marcus advances a claim; Priya's
// junior-technician ring-fence must be honoured). Locks auth, key validation,
// optimistic-lock 409, the junior flag plumb-through, and forbidden mapping.

const getServerSession = vi.fn();
const canSeeMoney = vi.fn();
vi.mock("@/lib/auth/redact-money", () => ({ canSeeMoney: (...args: unknown[]) => canSeeMoney(...args) }));
vi.mock("next-auth", () => ({
  getServerSession: (...a: unknown[]) => getServerSession(...a),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/rate-limiter", () => ({
  applyRateLimit: vi.fn().mockResolvedValue(null),
  getClientIp: vi.fn().mockReturnValue("1.2.3.4"),
}));
vi.mock("@/lib/csrf", () => ({ validateCsrf: vi.fn().mockReturnValue(null) }));
vi.mock("@/lib/idempotency", () => ({
  withIdempotency: async (
    request: { text: () => Promise<string> },
    _userId: string,
    cb: (raw: string) => Promise<unknown>,
  ) => cb(await request.text()),
}));

const transition = vi.fn();
vi.mock("@/lib/progress/service", () => ({
  TRANSITION_KEYS: ["submit_report", "close_claim", "record_payment", "issue_invoice"],
  transition: (...a: unknown[]) => transition(...a),
}));
const resolveProgressAuthority = vi.fn();
vi.mock("../_authority", () => ({
  resolveProgressAuthority: (...a: unknown[]) => resolveProgressAuthority(...a),
}));

import { POST } from "../transition/route";

function postReq(body: unknown): NextRequest {
  return new NextRequest("http://localhost/api/progress/r_1/transition", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json" },
  });
}
const ctx = { params: Promise.resolve({ reportId: "r_1" }) };

beforeEach(() => {
  canSeeMoney.mockReset().mockResolvedValue(true);
  getServerSession.mockReset();
  transition.mockReset();
  resolveProgressAuthority.mockReset();
  resolveProgressAuthority.mockResolvedValue({
    ok: true,
    role: "TECHNICIAN_JUNIOR",
    user: { email: "u@test.com", name: "Test User" },
  });
  getServerSession.mockResolvedValue({ user: { id: "u_1", role: "USER" } });
});

describe("POST /api/progress/[reportId]/transition", () => {
  it("returns 401 when unauthenticated", async () => {
    getServerSession.mockResolvedValueOnce(null);
    const res = await POST(postReq({ key: "submit_report" }), ctx);
    expect(res.status).toBe(401);
  });

  it("returns 400 for an unknown transition key", async () => {
    const res = await POST(postReq({ key: "teleport" }), ctx);
    expect(res.status).toBe(400);
  });

  it("advances the claim and plumbs the junior-technician flag through", async () => {
    transition.mockResolvedValueOnce({
      ok: true,
      data: { state: "REPORT_SUBMITTED" },
    });
    const res = await POST(postReq({ key: "submit_report" }), ctx);
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.data).toEqual({ state: "REPORT_SUBMITTED" });
    expect(resolveProgressAuthority).toHaveBeenCalledWith(
      expect.objectContaining({ user: expect.objectContaining({ id: "u_1" }) }),
      "r_1",
    );
    expect(transition.mock.calls[0][0]).toMatchObject({
      reportId: "r_1",
      actorUserId: "u_1",
      actorRole: "TECHNICIAN_JUNIOR",
    });
  });

  it("returns 409 on an optimistic-lock (stale version) conflict", async () => {
    transition.mockResolvedValueOnce({
      ok: false,
      code: "STALE_VERSION",
      message: "stale",
    });
    const res = await POST(
      postReq({ key: "submit_report", expectedVersion: 1 }),
      ctx,
    );
    expect(res.status).toBe(409);
    expect(res.headers.has("X-RestoreAssist-Idempotency-No-Cache")).toBe(false);
  });

  it.each([
    [false, true, "Ask the office to check the job before closing it."],
    [true, true, "Amount due $42"],
    [false, false, "Unresolved WHS incident"],
  ] as const)("handles a close refusal with money access %s and financial reason %s", async (allowed, financial, expected) => {
    canSeeMoney.mockResolvedValue(false).mockResolvedValueOnce(allowed);
    transition.mockResolvedValueOnce({
      ok: false, code: "GUARD_FAILED", financial,
      message: financial ? "Amount due $42" : "Unresolved WHS incident",
    });
    const res = await POST(postReq({ key: "close_claim" }), ctx);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ code: "GUARD_FAILED", error: expected });
    expect(res.headers.get("X-RestoreAssist-Idempotency-No-Cache")).toBe("true");
  });

  it("does not cache a close refused by the authority check", async () => {
    resolveProgressAuthority.mockResolvedValueOnce({ ok: false, status: 404, reason: "Not found" });
    const res = await POST(postReq({ key: "close_claim" }), ctx);
    expect(res.status).toBe(404);
    expect(res.headers.get("X-RestoreAssist-Idempotency-No-Cache")).toBe("true");
  });

  it.each(["record_payment", "issue_invoice", "close_claim"])("withholds %s evidence without money access", async (key) => {
    canSeeMoney.mockResolvedValue(false);
    transition.mockResolvedValueOnce({ ok: true, data: { id: "event", guardSnapshot: { amountDue: 42 } } });
    const res = await POST(postReq({ key }), ctx);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { id: "event" } });
    expect(res.headers.has("X-RestoreAssist-Idempotency-No-Cache")).toBe(false);
  });

  it("lets the same close request retry after a lock conflict", async () => {
    transition.mockResolvedValueOnce({ ok: false, code: "STALE_VERSION", message: "Refresh and retry" });
    const res = await POST(postReq({ key: "close_claim" }), ctx);
    expect(res.status).toBe(409);
    expect(res.headers.get("X-RestoreAssist-Idempotency-No-Cache")).toBe("true");
  });

  it("returns 403 when the junior-technician guard forbids the transition", async () => {
    transition.mockResolvedValueOnce({
      ok: false,
      code: "FORBIDDEN",
      message: "not allowed",
    });
    const res = await POST(postReq({ key: "submit_report" }), ctx);
    expect(res.status).toBe(403);
  });
});
