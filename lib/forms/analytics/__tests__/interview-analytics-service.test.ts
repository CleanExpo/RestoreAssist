import { beforeEach, describe, expect, it, vi } from "vitest";

const interviewSessionFindMany = vi.fn();
const interviewSessionCount = vi.fn();
const interviewSessionFindUnique = vi.fn();
const interviewSessionUpdate = vi.fn();
const userFindMany = vi.fn();

vi.mock("@/lib/prisma", () => ({
  prisma: {
    interviewSession: {
      findMany: (...args: unknown[]) => interviewSessionFindMany(...args),
      count: (...args: unknown[]) => interviewSessionCount(...args),
      findUnique: async (args: { select?: unknown }) => {
        const row = await interviewSessionFindUnique(args);
        // The second read: when the interview finished.
        return args.select && row
          ? { completedAt: row.completedAt ?? new Date() }
          : row;
      },
      updateMany: (...args: unknown[]) => interviewSessionUpdate(...args),
    },
    user: { findMany: (...args: unknown[]) => userFindMany(...args) },
  },
}));

import { InterviewAnalyticsService } from "../interview-analytics-service";

// Writable fields on the InterviewSession model (prisma/schema.prisma).
// The strict update mock below rejects anything else, mirroring Prisma's
// runtime PrismaClientValidationError ("Unknown argument") — which a plain
// resolved mock can never catch (RA-6983's repro requirement).
const INTERVIEW_SESSION_WRITABLE_FIELDS = new Set([
  "userId",
  "formTemplateId",
  "formSubmissionId",
  "status",
  "startedAt",
  "completedAt",
  "abandonedAt",
  "totalQuestionsAsked",
  "totalAnswersGiven",
  "estimatedTimeMinutes",
  "actualTimeMinutes",
  "answers",
  "autoPopulatedFields",
  "standardsReferences",
  "equipmentRecommendations",
  "estimatedEquipmentCost",
  "userTierLevel",
  "technicianExperience",
  "reportId",
]);

function strictInterviewSessionUpdate(args: { data: Record<string, unknown> }) {
  for (const key of Object.keys(args.data)) {
    if (!INTERVIEW_SESSION_WRITABLE_FIELDS.has(key)) {
      return Promise.reject(
        new Error(
          `Unknown argument \`${key}\`. Available options are marked with ?.`,
        ),
      );
    }
  }
  return Promise.resolve({ count: 1 });
}

beforeEach(() => {
  interviewSessionFindMany.mockReset();
  interviewSessionCount.mockReset();
  interviewSessionFindUnique.mockReset();
  interviewSessionUpdate.mockReset();
  interviewSessionFindMany.mockResolvedValue([]);
  interviewSessionCount.mockResolvedValue(0);
});

describe("InterviewAnalyticsService — bounded queries (RA-6968)", () => {
  it("getUserAnalyticsSummary caps rows with take and does not pull the full responses relation", async () => {
    await InterviewAnalyticsService.getUserAnalyticsSummary("user_1");

    const arg = interviewSessionFindMany.mock.calls[0][0];
    expect(typeof arg.take).toBe("number");
    expect(arg.take).toBeGreaterThan(0);
    expect(arg.include).toBeUndefined();
    // Must not silently fetch every nested response row.
    expect(JSON.stringify(arg.select ?? {})).not.toContain("responses");
  });

  it("getAggregateStatistics (no where clause — the worst offender) still caps with take", async () => {
    await InterviewAnalyticsService.getAggregateStatistics();

    const arg = interviewSessionFindMany.mock.calls[0][0];
    expect(typeof arg.take).toBe("number");
    expect(arg.take).toBeGreaterThan(0);
  });

  it("getAggregateStatisticsForUser caps with take, scoped to the given user", async () => {
    await InterviewAnalyticsService.getAggregateStatisticsForUser("user_2");

    const arg = interviewSessionFindMany.mock.calls[0][0];
    expect(arg.where).toEqual({ userId: "user_2" });
    expect(typeof arg.take).toBe("number");
    expect(arg.take).toBeGreaterThan(0);
  });

  it("getTemplatePerformanceAnalytics caps with take and selects questionId + answerValue on nested responses", async () => {
    await InterviewAnalyticsService.getTemplatePerformanceAnalytics(
      "template_1",
    );

    const arg = interviewSessionFindMany.mock.calls[0][0];
    expect(typeof arg.take).toBe("number");
    expect(arg.take).toBeGreaterThan(0);
    expect(arg.select.responses).toEqual({
      select: { questionId: true, answerValue: true },
      orderBy: { answeredAt: "asc" },
    });
  });

  it("still computes correct aggregates from a bounded result set", async () => {
    interviewSessionFindMany.mockResolvedValueOnce([
      { status: "COMPLETED", formTemplateId: "t1" },
      { status: "ABANDONED", formTemplateId: "t1" },
    ]);

    const summary =
      await InterviewAnalyticsService.getUserAnalyticsSummary("user_1");

    expect(summary.totalInterviewsSessions).toBe(2);
    expect(summary.completedSessions).toBe(1);
    expect(summary.abandonedSessions).toBe(1);
    expect(summary.completionRate).toBe(50);
  });
});

describe("InterviewAnalyticsService — silent truncation signal (RA-6975)", () => {
  it("getUserAnalyticsSummary reports sampleSize and truncated=false when under the cap", async () => {
    interviewSessionFindMany.mockResolvedValueOnce([
      { status: "COMPLETED", formTemplateId: "t1" },
    ]);
    interviewSessionCount.mockResolvedValueOnce(1);

    const summary =
      await InterviewAnalyticsService.getUserAnalyticsSummary("user_1");

    expect(summary.sampleSize).toBe(1);
    expect(summary.truncated).toBe(false);
  });

  it("getUserAnalyticsSummary flags truncated=true when the account has more sessions than the cap sampled", async () => {
    const capped = Array.from({ length: 5000 }, () => ({
      status: "COMPLETED",
      formTemplateId: "t1",
    }));
    interviewSessionFindMany.mockResolvedValueOnce(capped);
    // The account actually has more sessions than the 5000-row cap.
    interviewSessionCount.mockResolvedValueOnce(7300);

    const summary =
      await InterviewAnalyticsService.getUserAnalyticsSummary("user_1");

    expect(summary.sampleSize).toBe(5000);
    expect(summary.truncated).toBe(true);
  });

  it("getTemplatePerformanceAnalytics flags truncated=true when the template has more sessions than sampled", async () => {
    interviewSessionFindMany.mockResolvedValueOnce([
      { status: "COMPLETED", responses: [] },
    ]);
    interviewSessionCount.mockResolvedValueOnce(9000);

    const analytics =
      await InterviewAnalyticsService.getTemplatePerformanceAnalytics(
        "template_1",
      );

    expect(analytics.sampleSize).toBe(1);
    expect(analytics.truncated).toBe(true);
  });

  it("getAggregateStatistics and getAggregateStatisticsForUser both surface sampleSize/truncated", async () => {
    interviewSessionFindMany.mockResolvedValueOnce([]);
    const aggregate = await InterviewAnalyticsService.getAggregateStatistics();
    expect(aggregate.sampleSize).toBe(0);
    expect(aggregate.truncated).toBe(false);

    interviewSessionFindMany.mockResolvedValueOnce([
      { status: "COMPLETED", formTemplateId: "t1" },
    ]);
    interviewSessionCount.mockResolvedValueOnce(1);
    const forUser =
      await InterviewAnalyticsService.getAggregateStatisticsForUser("user_1");
    expect(forUser.sampleSize).toBe(1);
    expect(forUser.truncated).toBe(false);
  });

  it("does not run a count query when the sample is already empty", async () => {
    interviewSessionFindMany.mockResolvedValueOnce([]);

    await InterviewAnalyticsService.getUserAnalyticsSummary("user_1");

    expect(interviewSessionCount).not.toHaveBeenCalled();
  });
});

describe("InterviewAnalyticsService — dead-metric fix (RA-6975)", () => {
  it("computes averageFieldConfidence and totalFieldsAutoPopulated from the real autoPopulatedFields JSON column, not the nonexistent metadata field", async () => {
    interviewSessionFindMany.mockResolvedValueOnce([
      {
        status: "COMPLETED",
        formTemplateId: "t1",
        startedAt: null,
        completedAt: null,
        autoPopulatedFields: JSON.stringify({
          field_a: { value: "x", confidence: 80 },
          field_b: { value: "y", confidence: 100 },
        }),
      },
    ]);
    interviewSessionCount.mockResolvedValueOnce(1);

    const summary =
      await InterviewAnalyticsService.getUserAnalyticsSummary("user_1");

    expect(summary.totalFieldsAutoPopulated).toBe(2);
    expect(summary.averageFieldConfidence).toBe(90);
  });

  it("computes averageSessionDurationSeconds from real startedAt/completedAt, not the nonexistent metadata field", async () => {
    interviewSessionFindMany.mockResolvedValueOnce([
      {
        status: "COMPLETED",
        formTemplateId: "t1",
        startedAt: new Date("2026-01-01T00:00:00.000Z"),
        completedAt: new Date("2026-01-01T00:10:00.000Z"),
        autoPopulatedFields: null,
      },
    ]);
    interviewSessionCount.mockResolvedValueOnce(1);

    const summary =
      await InterviewAnalyticsService.getUserAnalyticsSummary("user_1");

    expect(summary.averageSessionDurationSeconds).toBe(600);
  });

  it("no longer exposes averageConflicts — the field never had a real backing column", async () => {
    interviewSessionFindMany.mockResolvedValueOnce([
      { status: "COMPLETED", formTemplateId: "t1" },
    ]);
    interviewSessionCount.mockResolvedValueOnce(1);

    const summary =
      await InterviewAnalyticsService.getUserAnalyticsSummary("user_1");

    expect(summary).not.toHaveProperty("averageConflicts");
  });

  it("detects skipped questions from the real answerValue field, not the nonexistent answer field", async () => {
    interviewSessionFindMany.mockResolvedValueOnce([
      {
        status: "COMPLETED",
        startedAt: null,
        completedAt: null,
        autoPopulatedFields: null,
        responses: [
          { questionId: "q1", answerValue: "a real answer" },
          { questionId: "q1", answerValue: "another real answer" },
        ],
      },
    ]);
    interviewSessionCount.mockResolvedValueOnce(1);

    const analytics =
      await InterviewAnalyticsService.getTemplatePerformanceAnalytics(
        "template_1",
      );

    // Both responses to q1 have a real, non-empty answerValue, so it must
    // not be reported as a difficult (high skip-rate) question.
    expect(
      analytics.mostDifficultQuestions.find((q) => q.questionId === "q1"),
    ).toBeUndefined();
  });

  it("still counts a genuinely empty answerValue as a skip", async () => {
    interviewSessionFindMany.mockResolvedValueOnce([
      {
        status: "COMPLETED",
        startedAt: null,
        completedAt: null,
        autoPopulatedFields: null,
        responses: [
          { questionId: "q1", answerValue: "" },
          { questionId: "q1", answerValue: null },
        ],
      },
    ]);
    interviewSessionCount.mockResolvedValueOnce(1);

    const analytics =
      await InterviewAnalyticsService.getTemplatePerformanceAnalytics(
        "template_1",
      );

    const q1 = analytics.mostDifficultQuestions.find(
      (q) => q.questionId === "q1",
    );
    expect(q1?.skipRate).toBe(100);
  });
});

describe("InterviewAnalyticsService — write-side schema validity (RA-6983)", () => {
  const SESSION = {
    id: "sess_1",
    userId: "user_1",
    formTemplateId: "template_1",
    startedAt: new Date(Date.now() - 5 * 60 * 1000),
    reportId: null,
    totalQuestionsAsked: 4,
    responses: [{ id: "resp_1" }],
  };

  it("trackSessionCompletion persists completion under a strict schema-validating client (no unknown `metadata` argument)", async () => {
    interviewSessionFindUnique.mockResolvedValue(SESSION);
    interviewSessionUpdate.mockImplementation(strictInterviewSessionUpdate);

    const metrics = await InterviewAnalyticsService.trackSessionCompletion(
      "sess_1",
      3,
      0.9,
      0,
    );

    // Under the old write shape the strict client rejects `metadata`, the
    // catch swallows it, and this returns null — the live complete route
    // then 404s a session that exists.
    expect(metrics).not.toBeNull();
    expect(interviewSessionUpdate).toHaveBeenCalledTimes(1);

    const { data } = interviewSessionUpdate.mock.calls[0][0];
    expect(data.status).toBe("COMPLETED");
    expect(data.completedAt).toBeInstanceOf(Date);
    expect(data).not.toHaveProperty("metadata");
    for (const key of Object.keys(data)) {
      expect(INTERVIEW_SESSION_WRITABLE_FIELDS.has(key)).toBe(true);
    }
  });

  it("trackSessionCompletion returns null only when the session is missing (the route's 404 must mean not-found)", async () => {
    interviewSessionFindUnique.mockResolvedValue(null);
    interviewSessionUpdate.mockImplementation(strictInterviewSessionUpdate);

    const metrics = await InterviewAnalyticsService.trackSessionCompletion(
      "sess_missing",
      0,
      0,
      0,
    );

    expect(metrics).toBeNull();
    expect(interviewSessionUpdate).not.toHaveBeenCalled();
  });

  it("computes duration and completion metrics from the real session row", async () => {
    interviewSessionFindUnique.mockResolvedValue(SESSION);
    interviewSessionUpdate.mockImplementation(strictInterviewSessionUpdate);

    const metrics = await InterviewAnalyticsService.trackSessionCompletion(
      "sess_1",
      3,
      0.9,
      1,
    );

    expect(metrics?.userId).toBe("user_1");
    expect(metrics?.formTemplateId).toBe("template_1");
    expect(metrics?.questionsAnswered).toBe(1);
    // SESSION.totalQuestionsAsked is 4 -> 1/4 answered = 25%, not the old
    // any-response-means-100% shortcut.
    expect(metrics?.totalQuestions).toBe(4);
    expect(metrics?.completionRate).toBe(25);
    expect(metrics?.totalDurationSeconds).toBeGreaterThanOrEqual(299);
    expect(metrics?.autoPopulatedFieldsCount).toBe(3);
    expect(metrics?.conflictCount).toBe(1);
  });
});

describe("InterviewAnalyticsService — real totalQuestions + completionRate (RA-6989)", () => {
  it("derives totalQuestions from the session's own totalQuestionsAsked (set at interview start), not a hardcoded 25", async () => {
    interviewSessionFindUnique.mockResolvedValue({
      id: "sess_2",
      userId: "user_1",
      formTemplateId: "template_1",
      startedAt: new Date(),
      reportId: null,
      totalQuestionsAsked: 12,
      responses: [
        { id: "r1", questionId: "q1" },
        { id: "r2", questionId: "q2" },
        { id: "r3", questionId: "q3" },
      ],
    });
    interviewSessionUpdate.mockImplementation(strictInterviewSessionUpdate);

    const metrics = await InterviewAnalyticsService.trackSessionCompletion(
      "sess_2",
      0,
      0,
      0,
    );

    expect(metrics?.totalQuestions).toBe(12);
    expect(metrics?.questionsAnswered).toBe(3);
    expect(metrics?.completionRate).toBe(25); // 3/12
  });

  it("counts a question answered twice once", async () => {
    interviewSessionFindUnique.mockResolvedValue({
      id: "sess_twice",
      userId: "user_1",
      formTemplateId: "template_1",
      startedAt: new Date(),
      reportId: null,
      totalQuestionsAsked: 4,
      responses: [
        { id: "r1", questionId: "q1" },
        { id: "r2", questionId: "q1" },
      ],
    });
    interviewSessionUpdate.mockImplementation(strictInterviewSessionUpdate);
    const metrics = await InterviewAnalyticsService.trackSessionCompletion(
      "sess_twice",
      0,
      0,
      0,
    );
    expect(metrics?.questionsAnswered).toBe(1);
    expect(metrics?.completionRate).toBe(25);
  });

  it("falls back to 25 when totalQuestionsAsked is 0 (legacy session predating the column)", async () => {
    interviewSessionFindUnique.mockResolvedValue({
      id: "sess_3",
      userId: "user_1",
      formTemplateId: "template_1",
      startedAt: new Date(),
      reportId: null,
      totalQuestionsAsked: 0,
      responses: [{ id: "r1" }],
    });
    interviewSessionUpdate.mockImplementation(strictInterviewSessionUpdate);

    const metrics = await InterviewAnalyticsService.trackSessionCompletion(
      "sess_3",
      0,
      0,
      0,
    );

    expect(metrics?.totalQuestions).toBe(25);
    expect(metrics?.completionRate).toBe(4); // round(1/25 * 100)
  });

  it("clamps completionRate at 100 when questionsAnswered exceeds totalQuestionsAsked", async () => {
    interviewSessionFindUnique.mockResolvedValue({
      id: "sess_4",
      userId: "user_1",
      formTemplateId: "template_1",
      startedAt: new Date(),
      reportId: null,
      totalQuestionsAsked: 2,
      responses: [
        { id: "r1", questionId: "q1" },
        { id: "r2", questionId: "q2" },
        { id: "r3", questionId: "q3" },
      ],
    });
    interviewSessionUpdate.mockImplementation(strictInterviewSessionUpdate);

    const metrics = await InterviewAnalyticsService.trackSessionCompletion(
      "sess_4",
      0,
      0,
      0,
    );

    expect(metrics?.completionRate).toBe(100);
  });
});

describe("InterviewAnalyticsService — completion write failure (RA-6989 — was RA-6983 review F1)", () => {
  it("rethrows when the completion write fails, so the route's fromException yields a 500 instead of a false 404", async () => {
    interviewSessionFindUnique.mockResolvedValue({
      id: "sess_1",
      userId: "user_1",
      formTemplateId: "template_1",
      startedAt: new Date(),
      reportId: null,
      totalQuestionsAsked: 5,
      responses: [],
    });
    interviewSessionUpdate.mockRejectedValue(new Error("db down"));

    // RA-6989: a transient write failure is not the same as "session not
    // found" — the old catch swallowed every error into `null`, which the
    // route mapped to a false 404. It must now propagate so the route's
    // `fromException` maps it to a 500.
    await expect(
      InterviewAnalyticsService.trackSessionCompletion("sess_1", 0, 0, 0),
    ).rejects.toThrow("db down");
  });

  it("still returns null (not a throw) for the genuine not-found case", async () => {
    interviewSessionFindUnique.mockResolvedValue(null);

    await expect(
      InterviewAnalyticsService.trackSessionCompletion("sess_missing", 0, 0, 0),
    ).resolves.toBeNull();
    expect(interviewSessionUpdate).not.toHaveBeenCalled();
  });
});

describe("InterviewAnalyticsService: whole and honest figures", () => {
  const list = [
    ["getUserAnalyticsSummary", () => InterviewAnalyticsService.getUserAnalyticsSummary("u")],
    ["getTemplatePerformanceAnalytics", () => InterviewAnalyticsService.getTemplatePerformanceAnalytics("t")],
    ["getAggregateStatisticsForUser", () => InterviewAnalyticsService.getAggregateStatisticsForUser("u")],
    ["getAggregateStatistics", () => InterviewAnalyticsService.getAggregateStatistics()],
    ["getTemplatePerformanceListForUser", () => InterviewAnalyticsService.getTemplatePerformanceListForUser("u")],
  ] as const;
  it.each(list)("%s fails when its query fails, and shows no zeroes", async (_name, run) => {
    interviewSessionFindMany.mockRejectedValue(new Error("db down"));
    await expect(run()).rejects.toThrow("db down");
  });

  const answered = (values: Array<string | null>) =>
    interviewSessionFindMany.mockResolvedValueOnce([
      {
        status: "COMPLETED",
        responses: values.map((answerValue) => ({ questionId: "q1", answerValue })),
      },
    ]);
  it.each([
    ["blank, then filled in", ["", "wet"], undefined],
    ["filled in, then cleared", ["wet", ""], 100],
  ])("goes by the last answer: %s", async (_name, values, skipRate) => {
    answered(values);
    const { mostDifficultQuestions } =
      await InterviewAnalyticsService.getTemplatePerformanceAnalytics("t");
    expect(mostDifficultQuestions[0]?.skipRate).toBe(skipRate);
  });

  /** 2,500 sessions, given out as the database would: in id order, by page. */
  const manySessions = () => {
    const rows = Array.from({ length: 2_500 }, (_, i) => ({
      id: String(i).padStart(5, "0"),
      userId: i < 2_499 ? "busy" : "quiet",
      formTemplateId: i < 2_499 ? "busy" : "quiet",
      status: "COMPLETED",
    }));
    interviewSessionFindMany.mockImplementation(
      async ({ cursor, take }: { cursor?: { id: string }; take: number }) => {
        const from = cursor ? rows.findIndex((r) => r.id === cursor.id) + 1 : 0;
        return rows.slice(from, from + take);
      },
    );
  };
  it("lists every template's sessions, however many there are", async () => {
    manySessions();
    const rows = await InterviewAnalyticsService.getTemplatePerformanceListForUser("u");
    expect(rows.map((r) => [r.templateId, r.sessionCount])).toEqual([
      ["busy", 2_499],
      ["quiet", 1],
    ]);
  });
  it("lists every person's sessions, however many there are", async () => {
    manySessions();
    userFindMany.mockResolvedValue([{ id: "busy" }, { id: "quiet" }]);
    const rows = await InterviewAnalyticsService.getUserPerformanceList(["busy", "quiet"]);
    expect(rows.map((r) => [r.userId, r.sessionCount])).toEqual([
      ["busy", 2_499],
      ["quiet", 1],
    ]);
  });
});
