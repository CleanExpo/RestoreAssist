/**
 * RA-6989 — POST /api/forms/interview/complete route-level tests.
 *
 * Covers the fix:
 *   - 400 when sessionId is missing from the body.
 *   - 404 only for the genuine not-found case (service resolves null).
 *   - 500 (not 404) when the service throws — a transient DB failure must
 *     not read as "session not found" (the 404-vs-500 conflation this
 *     ticket closes), and the response must not leak error.message
 *     (CLAUDE.md rule 9).
 *   - 200 with the `{ success, metrics }` envelope on the happy path.
 *
 * RA-909: the service is given the caller's own records to look in, and an
 * interview that is not among them is not found.
 *
 * No Idempotency-Key header is sent in any request, so withIdempotency
 * (real, unmocked) passes straight through to the handler — same pattern
 * as app/api/credits/use/__tests__/route.test.ts.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const getServerSession = vi.fn();
const trackSessionCompletion = vi.fn();
const ownRecords = vi.fn();

vi.mock("next-auth", () => ({
  getServerSession: (...args: unknown[]) => getServerSession(...args),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/forms/analytics", () => ({
  InterviewAnalyticsService: {
    trackSessionCompletion: (...args: unknown[]) =>
      trackSessionCompletion(...args),
  },
}));
vi.mock("@/lib/auth/own-records", () => ({
  ownRecords: (...args: unknown[]) => ownRecords(...args),
}));
// Only lib/idempotency uses it here, and only when a key is sent.
const records = vi.hoisted(() => ({ deleteMany: vi.fn(async () => ({ count: 1 })) }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    idempotencyRecord: {
      findUnique: async () => null,
      create: async () => ({ id: "rec" }),
      ...records,
    },
  },
}));

import { POST } from "../route";

function makeRequest(body: unknown, key?: string) {
  return new NextRequest("http://localhost/api/forms/interview/complete", {
    method: "POST",
    body: JSON.stringify(body),
    headers: {
      "Content-Type": "application/json",
      ...(key ? { "Idempotency-Key": key } : {}),
    },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  getServerSession.mockResolvedValue({ user: { id: "user_1" } });
  ownRecords.mockResolvedValue({ userId: "user_1" });
});

describe("POST /api/forms/interview/complete — auth", () => {
  it("401 when there is no session", async () => {
    getServerSession.mockResolvedValue(null);

    const res = await POST(makeRequest({ sessionId: "sess_1" }));

    expect(res.status).toBe(401);
    expect(trackSessionCompletion).not.toHaveBeenCalled();
  });
});

describe("POST /api/forms/interview/complete — validation", () => {
  it("400 when sessionId is missing", async () => {
    const res = await POST(
      makeRequest({
        autoPopulatedFieldsCount: 1,
        averageConfidence: 0.5,
        conflictCount: 0,
      }),
    );
    const json = await res.json();

    expect(res.status).toBe(400);
    expect(json.error.code).toBe("VALIDATION");
    expect(trackSessionCompletion).not.toHaveBeenCalled();
  });

  it.each([
    { sessionId: 7 },
    { sessionId: ["sess_1"] },
    { sessionId: "sess_1", autoPopulatedFieldsCount: "3" },
    { sessionId: "sess_1", autoPopulatedFieldsCount: -1 },
    { sessionId: "sess_1", averageConfidence: 101 },
    { sessionId: "sess_1", conflictCount: {} },
  ])("400 for %j", async (body) => {
    expect((await POST(makeRequest(body))).status).toBe(400);
    expect(trackSessionCompletion).not.toHaveBeenCalled();
  });
});

describe("POST /api/forms/interview/complete — trying again", () => {
  it("asks again with the same key once the last question is answered", async () => {
    const { InterviewUnfinishedError } = await import("@/lib/interview/complete-interview");
    trackSessionCompletion
      .mockRejectedValueOnce(new InterviewUnfinishedError(1))
      .mockResolvedValue({ sessionId: "sess_1" });
    const body = { sessionId: "sess_1" };
    expect((await POST(makeRequest(body, "finish-once-1"))).status).toBe(409);
    // The refusal is not kept to answer the next try with.
    expect(records.deleteMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: "rec", status: "PENDING" }),
    });
    expect((await POST(makeRequest(body, "finish-once-1"))).status).toBe(200);
  });
});

describe("POST /api/forms/interview/complete — cross-tenant IDOR (RA-909)", () => {
  it("finishes it only within the caller's own records, and 404s otherwise", async () => {
    const mine = { userId: "user_1", NOT: { createdAt: { gte: 1, lt: 2 } } };
    ownRecords.mockResolvedValue(mine);
    trackSessionCompletion.mockResolvedValue(null);

    const res = await POST(makeRequest({ sessionId: "sess_owned_by_user_2" }));
    const json = await res.json();

    expect(res.status).toBe(404);
    expect(json.error.code).toBe("NOT_FOUND");
    expect(ownRecords).toHaveBeenCalledWith("user_1");
    expect(trackSessionCompletion).toHaveBeenCalledWith("sess_owned_by_user_2", mine, 0, 0, 0);
  });

  it("still succeeds for the genuine owner", async () => {
    const metrics = {
      sessionId: "sess_1",
      userId: "user_1",
      formTemplateId: "template_1",
      startTime: "2026-01-01T00:00:00.000Z",
      endTime: "2026-01-01T00:02:00.000Z",
      totalDurationSeconds: 120,
      questionsAnswered: 4,
      totalQuestions: 8,
      completionRate: 50,
      status: "completed",
      autoPopulatedFieldsCount: 2,
      averageConfidence: 0.9,
      conflictCount: 0,
    };
    trackSessionCompletion.mockResolvedValue(metrics);

    const res = await POST(
      makeRequest({
        sessionId: "sess_1",
        autoPopulatedFieldsCount: 2,
        averageConfidence: 0.9,
        conflictCount: 0,
      }),
    );
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.success).toBe(true);
    expect(json.metrics).toEqual(metrics);
    expect(trackSessionCompletion).toHaveBeenCalledWith("sess_1", { userId: "user_1" }, 2, 0.9, 0);
  });
});

describe("POST /api/forms/interview/complete — 404 vs 500 (RA-6989)", () => {
  it("404s only when the service reports a genuine not-found (resolves null)", async () => {
    trackSessionCompletion.mockResolvedValue(null);

    const res = await POST(makeRequest({ sessionId: "sess_missing" }));
    const json = await res.json();

    expect(res.status).toBe(404);
    expect(json.error.code).toBe("NOT_FOUND");
  });

  it("500s (not 404) when the service throws — a transient DB failure is not 'not found'", async () => {
    trackSessionCompletion.mockRejectedValue(
      new Error("connection reset by peer"),
    );

    const res = await POST(makeRequest({ sessionId: "sess_1" }));
    const json = await res.json();

    expect(res.status).toBe(500);
    expect(json.error.code).toBe("INTERNAL");
    // RA-786 / CLAUDE.md rule 9: never leak error.message to the client.
    expect(JSON.stringify(json)).not.toContain("connection reset by peer");
  });
});

describe("POST /api/forms/interview/complete — happy path", () => {
  it("200s with the { success, metrics } envelope and forwards parsed body fields", async () => {
    const metrics = {
      sessionId: "sess_1",
      userId: "user_1",
      formTemplateId: "template_1",
      startTime: "2026-01-01T00:00:00.000Z",
      endTime: "2026-01-01T00:02:00.000Z",
      totalDurationSeconds: 120,
      questionsAnswered: 4,
      totalQuestions: 8,
      completionRate: 50,
      status: "completed",
      autoPopulatedFieldsCount: 2,
      averageConfidence: 0.9,
      conflictCount: 0,
    };
    trackSessionCompletion.mockResolvedValue(metrics);

    const res = await POST(
      makeRequest({
        sessionId: "sess_1",
        autoPopulatedFieldsCount: 2,
        averageConfidence: 0.9,
        conflictCount: 0,
      }),
    );
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(json.success).toBe(true);
    expect(json.metrics).toEqual(metrics);
    expect(trackSessionCompletion).toHaveBeenCalledWith(
      "sess_1",
      { userId: "user_1" },
      2,
      0.9,
      0,
    );
  });
});
