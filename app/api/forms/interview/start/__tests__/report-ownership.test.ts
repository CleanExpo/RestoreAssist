/**
 * RA-8887 (same kind as RA-8886) — POST /api/forms/interview/start stores the
 * body's reportId on InterviewSession (a real foreign key). The caller must be
 * able to link to that report before a session row is written.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

type Row = Record<string, unknown>;

const store = {
  reports: [] as Row[],
  sessions: [] as Row[],
};

const prismaMock = {
  $transaction: (run: (tx: unknown) => unknown): unknown => run(prismaMock),
  $queryRaw: async () => [{ id: "tmpl_own" }],
  user: {
    findUnique: vi.fn(async () => ({ id: "user_a", interviewTier: "STANDARD" })),
  },
  formTemplate: {
    findFirst: vi.fn(async () => ({
      id: "tmpl_own",
      userId: "user_a",
      isSystemTemplate: false,
      isActive: true,
    })),
  },
  interviewSession: {
    create: vi.fn(async ({ data }: { data: Row }) => {
      const row = { id: `sess_${store.sessions.length + 1}`, answers: null, ...data };
      store.sessions.push(row);
      return row;
    }),
  },
};

vi.mock("next-auth/next", () => ({
  getServerSession: vi.fn(async () => ({ user: { id: "user_a" } })),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
vi.mock("@/lib/interview", () => ({
  QuestionGenerationEngine: {
    estimateDuration: () => 10,
    generateQuestions: vi.fn(() => ({
      tieredQuestions: { tier1: [{ id: "q1" }], tier2: [], tier3: [] },
      estimatedDurationMinutes: 10,
      standardsCovered: [],
    })),
  },
  INTERVIEW_QUESTION_LIBRARY: {},
  getQuestionsForSubscriptionTier: vi.fn(),
}));
// A getter, so the store above is read when the route runs, not when the
// hoisted mock is first built.
vi.mock("@/lib/prisma", () => ({
  get prisma() {
    return prismaMock;
  },
}));
// Link reach is modelled by owner id, the rule this test pins.
vi.mock("@/lib/auth/assert-tenancy", () => ({
  canLinkRecord: vi.fn(
    async (
      session: { user: { id: string } },
      kind: string,
      id: unknown,
    ) =>
      kind === "report" &&
      store.reports.some((r) => r.id === id && r.userId === session.user.id),
  ),
}));

import { POST } from "../route";

function start(body: Record<string, unknown>) {
  return POST(
    new NextRequest("http://localhost/api/forms/interview/start", {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  store.reports = [
    { id: "rep_a", userId: "user_a" },
    { id: "rep_b", userId: "user_b" },
  ];
  store.sessions = [];
});

describe("POST /api/forms/interview/start - report ownership (RA-8887)", () => {
  it("404s and stores no session for another business's report", async () => {
    const res = await start({ formTemplateId: "tmpl_own", reportId: "rep_b" });
    expect(res.status).toBe(404);
    expect(store.sessions).toHaveLength(0);
  });

  it("stores a session linked to the caller's own report", async () => {
    const res = await start({ formTemplateId: "tmpl_own", reportId: "rep_a" });
    expect(res.status).toBe(200);
    expect(store.sessions).toHaveLength(1);
    expect(store.sessions[0]).toMatchObject({ reportId: "rep_a" });
  });

  it.each([0, 1, false, ["rep_a"], { id: "rep_a" }])(
    "400s and stores no session for a malformed reportId (%j)",
    async (reportId) => {
      const res = await start({ formTemplateId: "tmpl_own", reportId });
      expect(res.status).toBe(400);
      expect(store.sessions).toHaveLength(0);
    },
  );

  it("starts a session with no report", async () => {
    const res = await start({ formTemplateId: "tmpl_own" });
    expect(res.status).toBe(200);
    expect(store.sessions).toHaveLength(1);
  });
});
