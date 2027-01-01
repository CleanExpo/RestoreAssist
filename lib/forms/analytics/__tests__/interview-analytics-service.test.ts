import { beforeEach, describe, expect, it, vi } from "vitest";

const interviewSessionFindMany = vi.fn();
const interviewSessionCount = vi.fn();
const interviewSessionFindUnique = vi.fn();
const interviewSessionUpdate = vi.fn();

// Like the database: no row matches a missing interview, so nothing is read
// from it and an update of it fails.
const ownRecords = vi.hoisted(() => vi.fn());
vi.mock("@/lib/auth/own-records", () => ({ ownRecords }));
const usersFindMany = vi.hoisted(() => vi.fn());
const eventCreate = vi.hoisted(() => vi.fn(async (_args: unknown) => ({})));
vi.mock("@/lib/prisma", () => {
  const find = (...args: unknown[]) => interviewSessionFindUnique(...args);
  const prisma = {
    $transaction: (run: (tx: unknown) => unknown) => run(prisma),
    $queryRaw: async () => [],
    $executeRaw: async () => 0,
    user: { findMany: usersFindMany },
    // The business's own questions: all of them in use but this one.
    interviewQuestion: {
      findMany: async ({ where }: { where: { id: { in: string[] }; isActive?: boolean } }) =>
        where.id.in
          .filter((id) => where.isActive !== true || id !== "withdrawn")
          .map((id) => ({ id, text: id, type: "TEXT" })),
    },
    activationEvent: { count: async () => 0, create: eventCreate },
    interviewSession: {
      findMany: (...args: unknown[]) => interviewSessionFindMany(...args),
      count: (...args: unknown[]) => interviewSessionCount(...args),
      findUnique: find,
      findFirst: find,
      update: async (...args: unknown[]) => {
        if (!(await find(...args))) throw new Error("P2025: no row to update");
        return interviewSessionUpdate(...args);
      },
    },
  };
  return { prisma };
});
vi.mock("@/lib/analytics/track", () => ({ mirrorToPostHog: vi.fn() }));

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

const OWNER = "user_1";
/** An interview that asks these questions. */
const asks = (...ids: string[]) => ({
  standardsReferences: JSON.stringify(Object.fromEntries(ids.map((id) => [id, []]))),
  userTierLevel: "STANDARD",
  answers: null,
});
const VALID: Record<string, string> = {
  q5_temperature: "20",
  q6_humidity: "50",
  q11_plumbing_affected: "yes",
  q12_safety_hazards: "no",
};
const given = (questionId: string) => ({
  id: `r-${questionId}`,
  questionId,
  questionText: questionId,
  answerValue: VALID[questionId] ?? "answered",
  answerType: "TEXT",
  answeredAt: new Date("2026-01-01T00:01:00Z"),
});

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
  return Promise.resolve({});
}

beforeEach(() => {
  interviewSessionFindMany.mockReset();
  interviewSessionCount.mockReset();
  interviewSessionFindUnique.mockReset();
  interviewSessionUpdate.mockReset();
  eventCreate.mockClear();
  interviewSessionFindMany.mockResolvedValue([]);
  interviewSessionCount.mockResolvedValue(0);
  usersFindMany.mockReset().mockResolvedValue([]);
  ownRecords.mockReset().mockImplementation(async (userId: string) => ({ userId }));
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
      select: {
        id: true, questionId: true, questionText: true,
        answerValue: true, answerType: true, answeredAt: true,
      },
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

describe("InterviewAnalyticsService — whose interviews are counted", () => {
  const own = (userId: string) => ({ userId, NOT: { createdAt: { gte: 1, lt: 2 } } });
  const asked = () => interviewSessionFindMany.mock.calls[0][0].where;

  it.each([
    ["summary", () => InterviewAnalyticsService.getUserAnalyticsSummary("u1")],
    ["totals", () => InterviewAnalyticsService.getAggregateStatisticsForUser("u1")],
    ["templates", () => InterviewAnalyticsService.getTemplatePerformanceListForUser("u1")],
  ])("counts a person's own records in their %s", async (_name, run) => {
    ownRecords.mockImplementation(async (id: string) => own(id));
    await run();
    expect(asked()).toEqual(own("u1"));
  });

  it("uses the same rule for each person in a team", async () => {
    ownRecords.mockImplementation(async (id: string) => own(id));
    usersFindMany.mockResolvedValue([{ id: "u2", name: null, email: "" }]);
    const theirs = { OR: [{ userId: { in: ["u1", "u3"] } }, own("u2")] };
    await InterviewAnalyticsService.getUserPerformanceList(["u1", "u2", "u3"]);
    expect(asked()).toEqual(theirs);
    interviewSessionFindMany.mockClear();
    await InterviewAnalyticsService.getTemplatePerformanceAnalytics("t1", ["u1", "u2", "u3"]);
    expect(asked()).toEqual({ formTemplateId: "t1", ...theirs });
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

  it("getAggregateStatisticsForUser surfaces sampleSize/truncated", async () => {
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
          given("q1"),
          { ...given("q1"), id: "r-later" },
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

  it("does not count a question the answers rule out as skipped", async () => {
    const row = (area: string) => ({
      status: "COMPLETED", startedAt: null, completedAt: null, autoPopulatedFields: null,
      answers: JSON.stringify({ q3_affected_area: area }),
      responses: [{ ...given("q7_structural_damage"), answerValue: "" }],
    });
    interviewSessionFindMany.mockResolvedValueOnce([row("0_10")]).mockResolvedValueOnce([row("gt_50")]);
    const skipped = async () =>
      (await InterviewAnalyticsService.getTemplatePerformanceAnalytics("t1")).mostDifficultQuestions;
    expect(await skipped()).toEqual([]);
    expect(await skipped()).toEqual([{ questionId: "q7_structural_damage", skipRate: 100 }]);
  });

  it.each([
    ["summary", () => InterviewAnalyticsService.getUserAnalyticsSummary("u1")],
    ["totals", () => InterviewAnalyticsService.getAggregateStatisticsForUser("u1")],
    ["templates", () => InterviewAnalyticsService.getTemplatePerformanceListForUser("u1")],
    ["one template", () => InterviewAnalyticsService.getTemplatePerformanceAnalytics("t1")],
    ["team", () => InterviewAnalyticsService.getUserPerformanceList(["u1"])],
  ])("does not show a %s of nothing when it could not be read", async (_name, run) => {
    interviewSessionFindMany.mockRejectedValue(new Error("db down"));
    await expect(run()).rejects.toThrow("db down");
  });

  it("still counts a genuinely empty answerValue as a skip", async () => {
    interviewSessionFindMany.mockResolvedValueOnce([
      {
        status: "COMPLETED",
        startedAt: null,
        completedAt: null,
        autoPopulatedFields: null,
        responses: [
          { ...given("q1"), answerValue: "" },
          { ...given("q1"), id: "r-later", answerValue: null },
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

  it("counts one attempt at a question, the latest, and no follow-ups", async () => {
    const later = new Date("2026-01-02T00:00:00Z");
    const base = { status: "COMPLETED", startedAt: null, completedAt: null, autoPopulatedFields: null };
    interviewSessionFindMany.mockResolvedValueOnce([
      {
        ...base,
        answers: null,
        responses: [
          // Left blank, then answered.
          { ...given("q1"), answerValue: "" },
          { ...given("q1"), id: "later", answeredAt: later },
          { ...given("ai-suggestion-1"), answerValue: "" },
          { ...given("q2"), answerValue: "" },
          // Nobody is asked this any more.
          { ...given("withdrawn"), answerValue: "" },
        ],
      },
      // Answered on the interview itself, where the response stayed blank.
      { ...base, answers: '{"q3":"yes"}', responses: [{ ...given("q3"), answerValue: "" }] },
    ]);
    const { mostDifficultQuestions } =
      await InterviewAnalyticsService.getTemplatePerformanceAnalytics("template_1");
    expect(mostDifficultQuestions).toEqual([{ questionId: "q2", skipRate: 100 }]);
  });

  it("does not count the page's own copy of the answers as a field it filled in", async () => {
    const autoPopulatedFields = JSON.stringify({
      a: { value: "x", confidence: 80 },
      __autosave: { savedAt: "2026-01-01T00:00:00Z", answers: [] },
    });
    const row = { status: "COMPLETED", formTemplateId: "t1", autoPopulatedFields };
    interviewSessionFindMany.mockResolvedValue([row]);
    const summary = await InterviewAnalyticsService.getUserAnalyticsSummary("user_1");
    expect(summary.totalFieldsAutoPopulated).toBe(1);
    const totals = await InterviewAnalyticsService.getAggregateStatisticsForUser("user_1");
    expect(totals.averageFieldsPopulated).toBe(1);
    const [template] = await InterviewAnalyticsService.getTemplatePerformanceListForUser("user_1");
    expect(template.averageFieldsPopulated).toBe(1);
  });
});

describe("InterviewAnalyticsService — write-side schema validity (RA-6983)", () => {
  const SESSION = {
    id: "sess_1",
    userId: "user_1",
    formTemplateId: "template_1",
    startedAt: new Date(Date.now() - 5 * 60 * 1000),
    reportId: null,
    ...asks("q5_temperature", "q6_humidity"),
    totalQuestionsAsked: 2,
    responses: [given("q5_temperature"), given("q6_humidity")],
  };

  it("trackSessionCompletion persists completion under a strict schema-validating client (no unknown `metadata` argument)", async () => {
    interviewSessionFindUnique.mockResolvedValue(SESSION);
    interviewSessionUpdate.mockImplementation(strictInterviewSessionUpdate);

    const metrics = await InterviewAnalyticsService.trackSessionCompletion(
      "sess_1",
      OWNER,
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
      OWNER,
      0,
      0,
      0,
    );

    expect(metrics).toBeNull();
    expect(interviewSessionUpdate).not.toHaveBeenCalled();
    expect(eventCreate).not.toHaveBeenCalled();
  });

  it("computes duration and completion metrics from the real session row", async () => {
    interviewSessionFindUnique.mockResolvedValue(SESSION);
    interviewSessionUpdate.mockImplementation(strictInterviewSessionUpdate);

    const metrics = await InterviewAnalyticsService.trackSessionCompletion(
      "sess_1",
      OWNER,
      3,
      0.9,
      1,
    );

    expect(metrics?.userId).toBe("user_1");
    expect(metrics?.formTemplateId).toBe("template_1");
    expect(metrics?.questionsAnswered).toBe(2);
    expect(metrics?.totalQuestions).toBe(2);
    expect(metrics?.completionRate).toBe(100);
    expect(metrics?.totalDurationSeconds).toBeGreaterThanOrEqual(299);
    expect(metrics?.autoPopulatedFieldsCount).toBe(3);
    expect(metrics?.conflictCount).toBe(1);
  });
});

describe("InterviewAnalyticsService — real totalQuestions + completionRate (RA-6989)", () => {
  const finished = (over: object) => ({
    id: "sess_2",
    userId: "user_1",
    formTemplateId: "template_1",
    status: "COMPLETED",
    startedAt: new Date(),
    completedAt: new Date(),
    reportId: null,
    totalQuestionsAsked: 12,
    ...over,
  });
  const complete = () =>
    InterviewAnalyticsService.trackSessionCompletion("sess_2", OWNER, 0, 0, 0);

  it("counts the questions the interview asks, not a hardcoded 25, and nothing else", async () => {
    interviewSessionFindUnique.mockResolvedValue(
      finished({
        ...asks("q5_temperature", "q6_humidity", "q11_plumbing_affected", "q12_safety_hazards"),
        responses: [...Object.keys(VALID).map(given), given("never-asked")],
      }),
    );
    expect(await complete()).toMatchObject({
      totalQuestions: 4,
      questionsAnswered: 4,
      completionRate: 100,
    });
    // The lists show the same figures.
    expect(interviewSessionUpdate.mock.calls.at(-1)?.[0].data).toMatchObject({
      totalAnswersGiven: 4,
      totalQuestionsAsked: 4,
    });
  });

  it("does not finish one with questions open, though it was once marked finished", async () => {
    interviewSessionFindUnique.mockResolvedValue(
      finished({ ...asks("q5_temperature", "q6_humidity"), responses: [given("q5_temperature")] }),
    );
    await expect(complete()).rejects.toThrow("One question still needs an answer");
    expect(interviewSessionUpdate).not.toHaveBeenCalled();
  });

  it("works out the questions of an interview that did not save them, and goes by those", async () => {
    interviewSessionFindUnique.mockResolvedValue(
      finished({
        ...asks(),
        standardsReferences: null,
        totalQuestionsAsked: 0,
        responses: [given("q1_water_source")],
      }),
    );
    interviewSessionUpdate.mockImplementation(strictInterviewSessionUpdate);
    // Asks 16, less the one answered, and q7 and q10a, which nothing has brought in.
    await expect(complete()).rejects.toThrow(/\d+ questions still need an answer/);
    const { data } = interviewSessionUpdate.mock.calls[0][0];
    expect(Object.keys(JSON.parse(data.standardsReferences))).toHaveLength(16);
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
      ...asks("q5_temperature"),
      totalQuestionsAsked: 1,
      responses: [given("q5_temperature")],
    });
    interviewSessionUpdate.mockRejectedValue(new Error("db down"));

    // RA-6989: a transient write failure is not the same as "session not
    // found" — the old catch swallowed every error into `null`, which the
    // route mapped to a false 404. It must now propagate so the route's
    // `fromException` maps it to a 500.
    await expect(
      InterviewAnalyticsService.trackSessionCompletion("sess_1", OWNER, 0, 0, 0),
    ).rejects.toThrow("db down");
  });

  it("still returns null (not a throw) for the genuine not-found case", async () => {
    interviewSessionFindUnique.mockResolvedValue(null);

    await expect(
      InterviewAnalyticsService.trackSessionCompletion("sess_missing", OWNER, 0, 0, 0),
    ).resolves.toBeNull();
    expect(interviewSessionUpdate).not.toHaveBeenCalled();
    expect(eventCreate).not.toHaveBeenCalled();
  });
});
