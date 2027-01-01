/**
 * Work a person saves is saved once and saved whole, against a real database:
 * two interview answers sent together, and a hazard whose confirmation fails
 * half way. Mocks cannot show any of these.
 *
 * Runs only when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

vi.mock("next-auth", () => ({
  getServerSession: async () => ({ user: { id: ids.user } }),
}));
vi.mock("next-auth/next", () => ({
  getServerSession: async () => ({ user: { id: ids.user } }),
}));
vi.mock("@/lib/auth", () => ({ authOptions: {} }));
const failing = vi.hoisted(() => ({ incident: false, reply: false }));
vi.mock("@/lib/idempotency", async (original) => {
  const real = await original<typeof import("@/lib/idempotency")>();
  return {
    ...real,
    completeIdempotentSuccessInTransaction: async (
      ...args: Parameters<typeof real.completeIdempotentSuccessInTransaction>
    ) => {
      if (failing.reply) {
        failing.reply = false;
        throw new Error("stopped");
      }
      return real.completeIdempotentSuccessInTransaction(...args);
    },
  };
});
vi.mock("@/lib/whs/incident-lock", async (original) => {
  const real = await original<typeof import("@/lib/whs/incident-lock")>();
  return {
    ...real,
    lockInspectionIncidents: async (...args: Parameters<typeof real.lockInspectionIncidents>) => {
      if (failing.incident) throw new Error("write failed");
      return real.lockInspectionIncidents(...args);
    },
  };
});

import { prisma } from "@/lib/prisma";
import { InterviewAnalyticsService } from "@/lib/forms/analytics";
import { INTERVIEW_QUESTION_LIBRARY } from "@/lib/interview/question-templates";
import { POST as startInterview } from "../forms/interview/start/route";
import { GET as listInterviews } from "@/app/api/interviews/route";
import { GET as openInterview, PATCH as changeInterview } from "@/app/api/interviews/[id]/route";
import { POST as answerQuestion } from "../forms/interview/answer/route";
import { POST as finishInterview } from "../forms/interview/complete/route";
import { POST as confirmHazard } from "../live-teacher/hazard/confirm/route";

const S = `int-${Date.now().toString(36)}`;
const ids = vi.hoisted(() => ({ user: "" }));

const post = (path: string, body: unknown, key?: string) =>
  new NextRequest(`http://localhost${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(key ? { "Idempotency-Key": key } : {}),
    },
    body: JSON.stringify(body),
  });

/** Until this many requests are held up by a change that is not saved yet. */
const waitingFor = (query: string, requests: number) =>
  expect
    .poll(async () => {
      const [{ n }] = await prisma.$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE ${query}`;
      return Number(n);
    }, { timeout: 8_000 })
    .toBeGreaterThanOrEqual(requests);

describe.skipIf(!process.env.DATABASE_URL)("interviews and hazards, saved once and whole", () => {
  beforeAll(async () => {
    const user = await prisma.user.create({
      data: { email: `${S}@test.local`, role: "ADMIN", subscriptionStatus: "ACTIVE" },
    });
    ids.user = user.id;
    const org = await prisma.organization.create({
      data: { name: S, ownerId: user.id, country: "AU" },
    });
    await prisma.user.update({ where: { id: user.id }, data: { organizationId: org.id } });
  });

  afterAll(async () => {
    if (!ids.user) return;
    await prisma.wHSIncident.deleteMany({ where: { userId: ids.user } });
    await prisma.idempotencyRecord.deleteMany({ where: { scope: ids.user } });
    await prisma.user.update({ where: { id: ids.user }, data: { organizationId: null } });
    await prisma.organization.deleteMany({ where: { ownerId: ids.user } });
    await prisma.user.delete({ where: { id: ids.user } });
    await prisma.formTemplate.deleteMany({ where: { name: S } });
    await prisma.interviewQuestion.deleteMany({ where: { id: { startsWith: S } } });
  });

  it("keeps both of two answers sent together, and one response to each question", async () => {
    const template = await prisma.formTemplate.create({
      data: {
        name: S,
        formType: "CUSTOM",
        category: "CUSTOM",
        formSchema: "{}",
        userId: ids.user,
        createdBy: ids.user,
      },
    });
    const questions = [`${S}-q1`, `${S}-q2`, `${S}-q3`, `${S}-q4`];
    for (const [i, id] of questions.entries()) {
      await prisma.interviewQuestion.create({
        data: {
          id,
          text: `Question ${i + 1}`,
          type: "TEXT",
          standardsJustification: "Test question",
          fieldMappings: "[]",
        },
      });
    }
    const interview = await prisma.interviewSession.create({
      data: {
        userId: ids.user,
        formTemplateId: template.id,
        userTierLevel: "STANDARD",
        totalQuestionsAsked: 4,
        standardsReferences: JSON.stringify(Object.fromEntries(questions.map((q) => [q, []]))),
      },
    });
    const send = (questionId: string | undefined, answer: string, replaces?: string) =>
      answerQuestion(
        post("/api/forms/interview/answer", {
          sessionId: interview.id,
          questionId,
          answer,
          replaces,
        }),
      );

    const sent = await Promise.all(questions.map((q) => send(q, "first")));
    expect(sent.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    const { revision } = await sent[0].json();
    expect((await send(questions[0], "changed", revision)).status).toBe(200);
    expect((await send(undefined, "lost")).status).toBe(400);

    const saved = await prisma.interviewSession.findUniqueOrThrow({
      where: { id: interview.id },
      include: { responses: true },
    });
    expect(JSON.parse(saved.answers!)).toEqual({
      [questions[0]]: "changed",
      [questions[1]]: "first",
      [questions[2]]: "first",
      [questions[3]]: "first",
    });
    expect(saved.totalAnswersGiven).toBe(4);
    expect(saved.responses).toHaveLength(4);
    expect(
      saved.responses.find((r) => r.questionId === questions[0])?.answerValue,
    ).toBe("changed");
  });

  describe("an interview made of the standard questions", () => {
    const [q1, q2] = INTERVIEW_QUESTION_LIBRARY;
    const start = async (extra: object = {}) => {
      const template = await prisma.formTemplate.create({
        data: {
          name: S,
          formType: "CUSTOM",
          category: "CUSTOM",
          formSchema: "{}",
          userId: ids.user,
          createdBy: ids.user,
        },
      });
      return prisma.interviewSession.create({
        data: {
          userId: ids.user,
          formTemplateId: template.id,
          userTierLevel: "STANDARD",
          totalQuestionsAsked: 2,
          standardsReferences: JSON.stringify({ [q1.id]: [], [q2.id]: [] }),
          ...extra,
        },
      });
    };
    const complete = (id: string) =>
      InterviewAnalyticsService.trackSessionCompletion(id, ids.user, 0, 0, 0);
    const bothAnswered = {
      answers: JSON.stringify({ [q1.id]: "clean_water", [q2.id]: "lt_12h" }),
    };
    const send = (
      sessionId: string,
      questionId: string,
      answer: unknown,
      replaces?: string,
    ) =>
      answerQuestion(
        post("/api/forms/interview/answer", { sessionId, questionId, answer, replaces }),
      );
    const patch = (id: string, body: unknown) =>
      changeInterview(
        new NextRequest(`http://localhost/api/interviews/${id}`, {
          method: "PATCH",
          body: typeof body === "string" ? body : JSON.stringify(body),
        }),
        { params: Promise.resolve({ id }) },
      );
    const open = async (id: string) =>
      (
        await (
          await openInterview(new NextRequest(`http://localhost/api/interviews/${id}`), {
            params: Promise.resolve({ id }),
          })
        ).json()
      ).session;
    const read = (id: string) =>
      prisma.interviewSession.findUniqueOrThrow({
        where: { id },
        include: { responses: true },
      });

    it("saves a response to each, and reports one figure for progress and completion", async () => {
      const { id } = await start();
      expect((await (await send(id, q1.id, "clean_water")).json()).progressPercentage).toBe(50);
      await expect(complete(id)).rejects.toThrow("One question still needs an answer");
      expect((await (await send(id, q2.id, "lt_12h")).json()).progressPercentage).toBe(100);
      expect(await complete(id)).toMatchObject({ questionsAnswered: 2, completionRate: 100 });
      const { responses } = await read(id);
      expect(responses).toHaveLength(2);
      expect(responses.find((r) => r.questionId === q1.id)).toMatchObject({
        questionText: q1.text, answerType: q1.type.toUpperCase(),
      });
    });

    it("refuses a question that is not part of the interview, and saves nothing", async () => {
      const { id } = await start();
      const retired = await prisma.interviewQuestion.create({
        data: {
          id: `${S}-retired`,
          text: "Retired",
          type: "TEXT",
          standardsJustification: "Test question",
          fieldMappings: "[]",
          isActive: false,
        },
      });
      for (const questionId of ["made-up", "__proto__", retired.id]) {
        expect((await send(id, questionId, "x")).status).toBe(422);
      }
      const saved = await read(id);
      expect(saved).toMatchObject({ answers: null, status: "STARTED", totalAnswersGiven: 0 });
      expect(saved.responses).toEqual([]);
    });

    it("stays finished when an answer is corrected, and keeps its finishing time", async () => {
      const finished = new Date("2026-12-01T00:00:00Z");
      const { id } = await start();
      const first = await (await send(id, q1.id, "clean_water")).json();
      await send(id, q2.id, "lt_12h");
      await prisma.interviewSession.update({ where: { id }, data: { completedAt: finished } });
      const corrected = await send(id, q1.id, "grey_water", first.revision);
      expect(corrected.status).toBe(200);
      const { revision } = await corrected.json();
      expect(revision).not.toBe(first.revision);
      const saved = await read(id);
      expect(saved).toMatchObject({ status: "COMPLETED", completedAt: finished });
      expect(JSON.parse(saved.answers!)[q1.id]).toBe("grey_water");
      expect(saved.responses.find((r) => r.id === revision)?.answerValue).toBe("grey_water");
      const again = await complete(id);
      expect(again?.endTime).toEqual(finished);
      expect((await read(id)).completedAt).toEqual(finished);
    });

    it("gives one finishing time to two completions sent together", async () => {
      const { id } = await start(bothAnswered);
      const sent = await Promise.all(
        [1, 2, 3].map(() => complete(id)),
      );
      const { completedAt } = await read(id);
      expect(sent.map((m) => m?.endTime)).toEqual([completedAt, completedAt, completedAt]);
    });

    it("finishes with the last answer, once, and is not reopened by a page left open", async () => {
      const { id } = await start();
      await send(id, q1.id, "clean_water");
      expect((await read(id)).completedAt).toBeNull();
      await send(id, q2.id, "lt_12h");
      const { completedAt, status } = await read(id);
      expect(status).toBe("COMPLETED");
      expect(completedAt).toBeInstanceOf(Date);

      expect((await patch(id, { status: "IN_PROGRESS" })).status).toBe(409);
      expect((await patch(id, { status: "COMPLETED", completedAt: "2030-01-01" })).status).toBe(200);
      expect((await patch(id, { autoPopulatedFields: { a: 1 } })).status).toBe(200);
      expect(await read(id)).toMatchObject({
        status: "COMPLETED",
        completedAt,
        autoPopulatedFields: '{"a":1}',
      });
    });

    it("gives two pages that finish it together one finishing time, the server's own", async () => {
      const { id } = await start(bothAnswered);
      const before = Date.now();
      const sent = await Promise.all(
        ["2001-01-01", "2090-12-02"].map((completedAt) =>
          patch(id, { status: "COMPLETED", completedAt }),
        ),
      );
      expect(sent.map((r) => r.status)).toEqual([200, 200]);
      const { completedAt } = await read(id);
      expect(completedAt!.getTime()).toBeGreaterThanOrEqual(before);
      expect(completedAt!.getTime()).toBeLessThanOrEqual(Date.now());
      await complete(id);
      expect((await read(id)).completedAt).toEqual(completedAt);
    });

    it.each(["null", "[]", "{", '{"status":"DONE"}', '{"completedAt":"31/31/2026"}', '{"completedAt":"2026-02-30"}', '{"completedAt":"2026-02-30T10:00:00Z"}', '{"autoPopulatedFields":{"__autosave":"x"}}', '{"autoPopulatedFields":{"__autosave":{"savedAt":"soon","answers":[]}}}', '{"autoPopulatedFields":{"__autosave":{"savedAt":"2026-12-01T00:00:00Z","answers":"all"}}}', '{"autoPopulatedFields":"{"}', '{"autoPopulatedFields":[1]}'])(
      "refuses the change %s, and saves nothing",
      async (body) => {
        const { id } = await start({ autoPopulatedFields: '{"a":1}' });
        expect((await patch(id, body)).status).toBe(400);
        expect(await read(id)).toMatchObject({ status: "STARTED", completedAt: null, autoPopulatedFields: '{"a":1}' });
      },
    );

    it("keeps the fields read from the answers when the safety copy is saved, and the newest copy", async () => {
      const { id } = await start();
      const copy = (savedAt: string) => ({ autoPopulatedFields: { __autosave: { savedAt, answers: [] } } });
      await patch(id, { autoPopulatedFields: { waterClass: "Class 2" } });
      await patch(id, copy("2026-12-01T00:00:10Z"));
      await patch(id, copy("2026-12-01T00:00:05Z"));
      expect(JSON.parse((await read(id)).autoPopulatedFields!)).toEqual({
        waterClass: "Class 2",
        __autosave: { savedAt: "2026-12-01T00:00:10Z", answers: [] },
      });
      await patch(id, { autoPopulatedFields: { waterClass: "Class 3" } });
      expect(JSON.parse((await read(id)).autoPopulatedFields!)).toMatchObject({
        waterClass: "Class 3",
        __autosave: { savedAt: "2026-12-01T00:00:10Z" },
      });
    });

    it("records an owner's first finished interview once, however it was finished", async () => {
      const event = { userId: ids.user, eventName: "first_interview_completed" };
      const ways: [object, (id: string) => Promise<unknown>][] = [
        [asking(q1.id), (id) => send(id, q1.id, "clean_water")],
        [bothAnswered, complete],
        [bothAnswered, (id) => patch(id, { status: "COMPLETED" })],
      ];
      // Each records it when it is the first.
      for (const [made, finish] of ways) {
        await prisma.activationEvent.deleteMany({ where: event });
        const { id } = await start(made);
        await finish(id);
        expect((await read(id)).status).toBe("COMPLETED");
        expect(await prisma.activationEvent.count({ where: event })).toBe(1);
      }
      await prisma.activationEvent.deleteMany({ where: event });
      const made = await Promise.all(ways.map(([extra]) => start(extra)));
      await Promise.all(ways.map(([, finish], i) => finish(made[i].id)));
      expect(await prisma.activationEvent.count({ where: event })).toBe(1);
    });

    it.each([[false, true], ["no", "yes"]])("does not wait for a question %s rules out", async (noAnswer, yesAnswer) => {
      const ruledOut = INTERVIEW_QUESTION_LIBRARY.find((q) =>
        q.conditionalShows?.some((c) => c.field === "q13_insurance_claim"),
      )!;
      const asked = JSON.stringify({ q13_insurance_claim: [], [ruledOut.id]: [] });
      const no = await start({ standardsReferences: asked });
      expect(await (await send(no.id, "q13_insurance_claim", noAnswer)).json()).toMatchObject({
        totalAnswered: 1,
        totalQuestions: 1,
        progressPercentage: 100,
        sessionStatus: "COMPLETED",
      });
      const yes = await start({ standardsReferences: asked });
      expect(await (await send(yes.id, "q13_insurance_claim", yesAnswer)).json()).toMatchObject({
        totalAnswered: 1,
        totalQuestions: 2,
        sessionStatus: "IN_PROGRESS",
      });
    });

    const asking = (...questionIds: string[]) => ({
      standardsReferences: JSON.stringify(Object.fromEntries(questionIds.map((id) => [id, []]))),
      totalQuestionsAsked: questionIds.length,
    });

    it.each([["yes", "q10_electrical_affected", "q10a_electrical_type", ["panel"]], ["gt_50", "q3_affected_area", "q7_structural_damage", "yes"]])(
      "opens again when a correction to %s brings in an unanswered question, until it is answered",
      async (correction, first, brought, answer) => {
        const no = first === "q3_affected_area" ? "0_10" : "no";
        const { id } = await start(asking(first, brought));
        const { revision } = await (await send(id, first, no)).json();
        const finished = await read(id);
        expect(finished).toMatchObject({ status: "COMPLETED", totalQuestionsAsked: 1, totalAnswersGiven: 1 });

        expect(await (await send(id, first, correction, revision)).json()).toMatchObject({
          totalAnswered: 1,
          totalQuestions: 2,
          sessionStatus: "IN_PROGRESS",
        });
        // The lists read these two figures and the status from the interview.
        expect(await read(id)).toMatchObject({
          status: "IN_PROGRESS",
          completedAt: null,
          totalQuestionsAsked: 2,
          totalAnswersGiven: 1,
        });
        // Nothing else can finish it either while the question is open.
        expect((await patch(id, { status: "COMPLETED" })).status).toBe(409);
        await expect(
          complete(id),
        ).rejects.toThrow("One question still needs an answer");
        expect((await read(id)).status).toBe("IN_PROGRESS");

        await send(id, brought, answer);
        expect(await read(id)).toMatchObject({ status: "COMPLETED", totalAnswersGiven: 2 });
      },
    );

    it("shows an answer that no longer applies apart from the rest, and brings it back when corrected", async () => {
      const { id } = await start(asking("q10_electrical_affected", "q10a_electrical_type", q1.id));
      const yes = await (await send(id, "q10_electrical_affected", "yes")).json();
      await send(id, "q10a_electrical_type", ["panel"]);
      const no = await (await send(id, "q10_electrical_affected", "no", yes.revision)).json();
      const idsOf = (list: { questionId: string }[]) => list.map((a) => a.questionId);
      const shut = await open(id);
      expect(idsOf(shut.responses)).toEqual(["q10_electrical_affected"]);
      expect(idsOf(shut.ruledOut)).toEqual(["q10a_electrical_type"]);
      await send(id, "q10_electrical_affected", "yes", no.revision);
      expect(idsOf((await open(id)).responses).sort()).toEqual(["q10_electrical_affected", "q10a_electrical_type"]);
    });

    it("refuses an answer from a page that has not seen the newer one, and says what it is", async () => {
      const { id } = await start();
      const first = await (await send(id, q1.id, "clean_water")).json();
      const second = await (await send(id, q1.id, "grey_water", first.revision)).json();
      // Another tab, and one that never saw any answer.
      for (const seen of [first.revision, undefined]) {
        const late = await send(id, q1.id, "black_water", seen);
        expect(late.status).toBe(409);
        expect((await late.json()).current).toEqual({ answer: "grey_water", revision: second.revision });
      }
      // The same answer again, after its reply was lost, is a success.
      expect(await (await send(id, q1.id, "grey_water", first.revision)).json()).toMatchObject({
        success: true,
        revision: second.revision,
      });
      const { answers, responses } = await read(id);
      expect(JSON.parse(answers!)).toEqual({ [q1.id]: "grey_water" });
      expect(responses.map((r) => r.answerValue)).toEqual(["grey_water"]);
      // Knowing what it replaces, it goes through.
      expect((await send(id, q1.id, "black_water", second.revision)).status).toBe(200);
    });

    it.each(["12345678901234567", "null", "[1]", '{"a":1}', "true", '"quoted"', " spaced "])(
      "gives back the typed words %s exactly as typed",
      async (typed) => {
        const { id } = await start(asking("q13a_insurance_company", q1.id));
        await prisma.interviewSession.update({
          where: { id },
          data: { answers: JSON.stringify({ q13_insurance_claim: "yes" }) },
        });
        await send(id, "q13a_insurance_company", typed);
        await answerQuestion(
          post("/api/forms/interview/answer", {
            sessionId: id, questionId: "ai-suggestion-1", followUpQuestion: "Which policy?", answer: typed,
          }),
        );
        // An older interview can have only the response.
        await prisma.interviewSession.update({
          where: { id },
          data: { answers: JSON.stringify({ q13_insurance_claim: "yes" }) },
        });
        const { responses } = await open(id);
        const given = (q: string) => responses.find((a: { questionId: string }) => a.questionId === q)?.answer;
        expect(given("q13a_insurance_company")).toBe(typed);
        expect(given("ai-suggestion-1")).toBe(typed);
      },
    );

    it("gives back one answer to each question of an older interview: the correction, with its kind", async () => {
      const { id } = await start({
        ...asking(q1.id, q2.id, "q4_materials"),
        answers: JSON.stringify({ [q2.id]: "gt_72h", q4_materials: ["carpet"] }),
      });
      for (const [i, answerValue] of ["lt_12h", "12_48h"].entries()) {
        await prisma.interviewResponse.create({
          data: {
            interviewSessionId: id, questionId: q2.id, questionText: q2.text,
            answerType: "MULTIPLE_CHOICE", answerValue, answeredAt: new Date(2026, 0, i + 1),
          },
        });
      }
      await answerQuestion(
        post("/api/forms/interview/answer", {
          sessionId: id, questionId: "ai-suggestion-1", followUpQuestion: "Was the power off?", answer: "Yes",
        }),
      );
      const { responses, totalAnswersGiven } = await open(id);
      // The follow-up is not one of the questions, so it does not count as one.
      expect(totalAnswersGiven).toBe(2);
      expect(responses).toHaveLength(3);
      expect(responses).toEqual(expect.arrayContaining([
        // Neither response was this answer, so when it was given is not known.
        expect.objectContaining({ questionId: q2.id, answer: "gt_72h", answeredAt: null }),
        expect.objectContaining({
          questionId: "q4_materials", answer: ["carpet"], answerType: "MULTISELECT",
          questionText: "What materials are affected? (Select all)",
        }),
        expect.objectContaining({ questionId: "ai-suggestion-1", questionText: "AI follow-up: Was the power off?", answer: "Yes" }),
      ]));
    });

    it("saves an accepted follow-up once, however often it is sent", async () => {
      const { id } = await start();
      const accept = (answer: string, replaces?: string) =>
        answerQuestion(
          post("/api/forms/interview/answer", {
            sessionId: id, questionId: "ai-suggestion-1", followUpQuestion: "Why?", answer, replaces,
          }),
        );
      const { revision } = await (await accept("Rain")).json();
      expect((await accept("Rain")).status).toBe(200);
      expect((await accept("Hail")).status).toBe(409);
      expect((await accept("Hail", revision)).status).toBe(200);
      expect((await read(id)).responses.map((r) => r.answerValue)).toEqual(["Hail"]);
    });

    it.each([
      [q1.id, ""], [q1.id, null], [q1.id, "salt_water"], [q1.id, ["clean_water"]],
      ["q4_materials", []], ["q4_materials", ["paper"]], ["q5_temperature", "warm"], ["q5_temperature", ""],
      ["q10_electrical_affected", "maybe"], ["q13a_insurance_company", "   "],
    ])("does not take %s answered with %j", async (questionId, answer) => {
      const { id } = await start(asking(questionId));
      const refused = await send(id, questionId, answer);
      expect(refused.status).toBe(422);
      expect((await refused.json()).error.message).toMatch(/^(Choose|Enter)/);
      expect(await read(id)).toMatchObject({ answers: null, status: "STARTED", totalAnswersGiven: 0, responses: [] });
    });

    it("does not count a blank an older interview saved", async () => {
      const { id } = await start({ ...asking(q1.id, q2.id), answers: JSON.stringify({ [q2.id]: "" }) });
      expect(await (await send(id, q1.id, "clean_water")).json()).toMatchObject({
        totalAnswered: 1, totalQuestions: 2, sessionStatus: "IN_PROGRESS",
      });
    });

    it("neither reads nor changes an interview that stopped being theirs while it waited", async () => {
      const { id } = await start(asking(q1.id));
      const other = await prisma.user.create({ data: { email: `${S}-other@test.local` } });
      try {
        let waiting: Promise<Response>[] = [];
        await prisma.$transaction(async (tx) => {
          await tx.interviewSession.update({ where: { id }, data: { userId: other.id } });
          waiting = [send(id, q1.id, "clean_water"), patch(id, { status: "COMPLETED" })];
          // Both are now waiting for this change to be saved.
          await waitingFor('%"InterviewSession"%FOR UPDATE%', 2);
        }, { timeout: 15_000 });
        expect((await Promise.all(waiting)).map((r) => r.status)).toEqual([404, 404]);
        expect(await read(id)).toMatchObject({ answers: null, status: "STARTED", completedAt: null, responses: [] });
        // And no question asked afterwards tells them it is there.
        expect((await send(id, "made-up", "x")).status).toBe(404);
      } finally {
        await prisma.user.delete({ where: { id: other.id } });
      }
    });

    it("refuses a standard question this interview did not ask", async () => {
      const { id } = await start({ standardsReferences: JSON.stringify({ [q1.id]: [] }) });
      expect((await send(id, q2.id, "lt_12h")).status).toBe(422);
      expect((await send(id, q1.id, "clean_water")).status).toBe(200);
    });

    it("carries on with the questions it started with, and starts no other", async () => {
      const begin = (body: object) =>
        startInterview(
          new NextRequest("http://localhost/api/forms/interview/start", {
            method: "POST",
            body: JSON.stringify(body),
          }),
        ).then(async (res) => ({ status: res.status, body: await res.json() }));
      const template = (await prisma.interviewSession.findUniqueOrThrow({
        where: { id: (await start()).id },
      })).formTemplateId;
      const all = (shown: { tieredQuestions: object }) =>
        Object.values(shown.tieredQuestions).flat().map((q) => (q as { id: string }).id);
      const mould = await begin({ formTemplateId: template, jobType: "MOLD" });
      expect(all(mould.body)).not.toContain("q1_water_source");
      const before = await prisma.interviewSession.count();
      // The link back to it does not say what kind of job it is.
      const again = await begin({
        formTemplateId: template,
        jobType: "WATER_DAMAGE",
        resumeSessionId: mould.body.sessionId,
      });
      expect(again.body.sessionId).toBe(mould.body.sessionId);
      expect(all(again.body)).toEqual(all(mould.body));
      expect(await prisma.interviewSession.count()).toBe(before);
      expect(
        (await begin({ formTemplateId: template, resumeSessionId: "missing" })).status,
      ).toBe(404);
      // Nor does it carry on under a form it was not started from.
      const other = (await prisma.interviewSession.findUniqueOrThrow({
        where: { id: (await start()).id },
      })).formTemplateId;
      expect(
        (await begin({ formTemplateId: other, resumeSessionId: mould.body.sessionId })).status,
      ).toBe(400);
      for (const body of [null, "x", { formTemplateId: 7 }]) {
        expect((await begin(body as object)).status).toBe(400);
      }
    });

    describe("started before its questions were saved with it", () => {
      const older = { standardsReferences: null, totalQuestionsAsked: 0 };

      it("counts an answer saved only as a response, and is not finished early", async () => {
        const { id } = await start(older);
        await prisma.interviewResponse.create({
          data: { interviewSessionId: id, questionId: q1.id, questionText: "Old", answerType: "MULTIPLE_CHOICE", answerValue: "grey_water" },
        });
        const shown = await (await send(id, q2.id, "lt_12h")).json();
        // 16, less the two that nothing has brought in.
        expect(shown).toMatchObject({ totalAnswered: 2, totalQuestions: 14, progressPercentage: 14 });
        await expect(complete(id)).rejects.toThrow("12 questions still need an answer");
        expect((await patch(id, { status: "COMPLETED" })).status).toBe(409);
        expect((await read(id)).status).toBe("IN_PROGRESS");
      });

      it("keeps the questions it worked out, though it can't be finished yet", async () => {
        for (const finish of [
          (id: string) => patch(id, { status: "COMPLETED" }),
          (id: string) => complete(id).catch(() => null),
        ]) {
          const { id } = await start(older);
          await finish(id);
          expect(await read(id)).toMatchObject({ status: "STARTED", completedAt: null });
          expect(Object.keys(JSON.parse((await read(id)).standardsReferences!))).toHaveLength(16);
        }
      });

      it("says how many were never answered when it was marked finished", async () => {
        const { id } = await start({
          ...older, status: "COMPLETED", completedAt: new Date("2026-01-01"),
          answers: JSON.stringify({ [q1.id]: "grey_water", [q2.id]: "lt_12h" }),
        });
        expect(await open(id)).toMatchObject({
          status: "COMPLETED", unanswered: 12, totalAnswersGiven: 2, totalQuestionsAsked: 14,
        });
      });

      it("refuses a question its plan never asked", async () => {
        const { id } = await start(older);
        expect((await send(id, "q16_occupant_health", "yes")).status).toBe(422);
        expect((await send(id, q1.id, "clean_water")).status).toBe(200);
      });

      it("opens again when a correction brings in a question, though others were left", async () => {
        const { id } = await start({
          ...older,
          status: "COMPLETED",
          completedAt: new Date("2026-01-01"),
          answers: JSON.stringify({ [q1.id]: "clean_water", q10_electrical_affected: "no" }),
        });
        // q14 applies to anything but clean water.
        expect((await send(id, q1.id, "grey_water", "interview")).status).toBe(200);
        expect((await read(id)).status).toBe("IN_PROGRESS");
      });

      it("is not called finished while questions have no answer, though it was marked so", async () => {
        const { id } = await start({
          ...older, status: "COMPLETED", completedAt: new Date("2026-01-01"),
          answers: JSON.stringify({ [q1.id]: "clean_water", [q2.id]: "gt_72h" }),
        });
        expect((await patch(id, { status: "COMPLETED" })).status).toBe(409);
        expect(await (await send(id, q2.id, "lt_12h", "interview")).json()).toMatchObject({
          sessionStatus: "IN_PROGRESS", session: { status: "IN_PROGRESS", completedAt: null },
        });
        expect(await read(id)).toMatchObject({ status: "IN_PROGRESS", completedAt: null });
      });

      it("is carried on as the mould job it was, whatever the link says, from then on", async () => {
        const { id, formTemplateId } = await start({ ...older, totalQuestionsAsked: 15 });
        const res = await startInterview(
          post("/api/forms/interview/start", {
            formTemplateId, jobType: "WATER_DAMAGE", resumeSessionId: id,
          }),
        );
        const { tieredQuestions } = await res.json();
        const shown = Object.values(tieredQuestions).flat().map((q) => (q as { id: string }).id);
        expect(shown).toHaveLength(15);
        expect(shown).not.toContain(q1.id);
        expect(Object.keys(JSON.parse((await read(id)).standardsReferences!)).sort()).toEqual(shown.sort());
        expect((await send(id, q1.id, "clean_water")).status).toBe(422);
      });
    });

    it("refuses an answer to a question another page has just ruled out", async () => {
      const { id } = await start(asking("q10_electrical_affected", "q10a_electrical_type"));
      const { revision } = await (await send(id, "q10_electrical_affected", "yes")).json();
      await send(id, "q10_electrical_affected", "no", revision);
      const late = await send(id, "q10a_electrical_type", ["panel"]);
      expect(late.status).toBe(422);
      const said = await late.json();
      expect(said.error.message).toMatch(/no longer applies\. Nothing was saved/);
      // With the interview as it is now, so the page can move on.
      expect(said.session).toMatchObject({ id, progress: { answered: 1, total: 1 } });
      expect(JSON.parse((await read(id)).answers!)).toEqual({ q10_electrical_affected: "no" });
    });

    it("saves a correction to typed words that only look like a yes", async () => {
      const { id } = await start({
        ...asking("q13_insurance_claim", "q13a_insurance_company"),
        answers: JSON.stringify({ q13_insurance_claim: "yes" }),
      });
      const { revision } = await (await send(id, "q13a_insurance_company", "yes")).json();
      expect((await send(id, "q13a_insurance_company", "true", revision)).status).toBe(200);
      expect(JSON.parse((await read(id)).answers!).q13a_insurance_company).toBe("true");
    });

    it("stays abandoned when a late answer or finish arrives, until it is opened again", async () => {
      const { id, formTemplateId } = await start({ answers: JSON.stringify({ [q2.id]: "lt_12h" }) });
      expect((await patch(id, { status: "ABANDONED" })).status).toBe(200);
      expect((await send(id, q1.id, "clean_water")).status).toBe(409);
      expect((await patch(id, { status: "COMPLETED" })).status).toBe(409);
      const left = await read(id);
      expect(left).toMatchObject({ status: "ABANDONED", completedAt: null, responses: [] });
      expect(left.abandonedAt).toBeInstanceOf(Date);
      // Nor by a page left open, or by an answer it already has.
      expect((await patch(id, { status: "IN_PROGRESS" })).status).toBe(409);
      expect(await (await send(id, q2.id, "lt_12h")).json()).toMatchObject({ sessionStatus: "ABANDONED" });
      expect(await read(id)).toEqual(left);
      // And not by opening it when it cannot be opened.
      const template = { where: { id: formTemplateId } };
      const other = await prisma.user.create({ data: { email: `${S}-form@test.local` } });
      await prisma.formTemplate.update({ ...template, data: { userId: other.id } });
      const resume = () =>
        startInterview(post("/api/forms/interview/start", { formTemplateId, resumeSessionId: id }));
      expect((await resume()).status).toBe(404);
      expect((await read(id)).status).toBe("ABANDONED");
      await prisma.formTemplate.update({ ...template, data: { userId: ids.user } });
      await prisma.user.delete({ where: { id: other.id } });
      expect((await (await resume()).json()).session).toMatchObject({
        status: "IN_PROGRESS", responses: [{ questionId: q2.id, answer: "lt_12h" }],
      });
      expect(await read(id)).toMatchObject({ status: "IN_PROGRESS", abandonedAt: null });
      expect((await send(id, q1.id, "clean_water")).status).toBe(200);
    });

    it("answers a retry with the same key from what is saved now", async () => {
      const { id } = await start();
      const { revision } = await (await send(id, q1.id, "clean_water")).json();
      const other = await prisma.user.create({ data: { email: `${S}-later@test.local` } });
      const again = () =>
        answerQuestion(
          post(
            "/api/forms/interview/answer",
            { sessionId: id, questionId: q1.id, answer: "grey_water" },
            `${S}-retry`,
          ),
        );
      try {
        expect((await (await again()).json()).current).toEqual({ answer: "clean_water", revision });
        await prisma.interviewSession.update({ where: { id }, data: { userId: other.id } });
        const later = await again();
        expect(later.status).toBe(404);
        expect(JSON.stringify(await later.json())).not.toContain("clean_water");
      } finally {
        await prisma.user.delete({ where: { id: other.id } });
      }
    });

    it("finishes and counts only the interviews that are still a person's own", async () => {
      const { organizationId } = await prisma.user.findUniqueOrThrow({ where: { id: ids.user } });
      const owner = ids.user;
      const moved = await prisma.user.create({
        data: {
          email: `${S}-moved@test.local`,
          organizationLeftId: organizationId,
          organizationLeftAt: new Date(Date.now() - 60_000),
        },
      });
      try {
        const before = await start({ ...bothAnswered, userId: moved.id, createdAt: new Date(Date.now() - 120_000) });
        const since = await start({ ...bothAnswered, userId: moved.id });
        ids.user = moved.id;
        const finish = async (sessionId: string) =>
          (await finishInterview(post("/api/forms/interview/complete", { sessionId }))).status;
        expect([await finish(before.id), await finish(since.id)]).toEqual([404, 200]);
        expect((await read(before.id)).status).toBe("STARTED");
        for (const total of [
          (await InterviewAnalyticsService.getAggregateStatisticsForUser(moved.id)).totalSessions,
          (await InterviewAnalyticsService.getUserAnalyticsSummary(moved.id)).totalInterviewsSessions,
          (await InterviewAnalyticsService.getUserPerformanceList([owner, moved.id])).find(
            (u) => u.userId === moved.id,
          )?.sessionCount,
        ]) {
          expect(total).toBe(1);
        }
      } finally {
        ids.user = owner;
        await prisma.idempotencyRecord.deleteMany({ where: { scope: moved.id } });
        await prisma.user.delete({ where: { id: moved.id } });
      }
    });

    it("keeps the other fields when a few are saved, and a copy of the answers as they are now", async () => {
      const { id } = await start();
      const { revision } = await (await send(id, q1.id, "clean_water")).json();
      await send(id, q1.id, "grey_water", revision);
      await patch(id, { autoPopulatedFields: { waterClass: "Class 2", source: "Tap" } });
      await patch(id, { autoPopulatedFields: { waterClass: "Class 3" } });
      // A page left open since before the correction.
      const stale = [{ questionId: q1.id, questionText: "", answer: "clean_water" }];
      await patch(id, {
        autoPopulatedFields: { __autosave: { savedAt: "2030-01-01T00:00:00Z", answers: stale } },
      });
      expect(JSON.parse((await read(id)).autoPopulatedFields!)).toEqual({
        waterClass: "Class 3",
        source: "Tap",
        __autosave: {
          savedAt: "2030-01-01T00:00:00Z",
          answers: [{ questionId: q1.id, questionText: q1.text, answer: "grey_water" }],
        },
      });
    });

    it("starts one interview, though the server stops before it can answer", async () => {
      const { formTemplateId, id: other } = await start();
      const key = `${S}-start-once`;
      const begin = () =>
        startInterview(post("/api/forms/interview/start", { formTemplateId }, key));
      const made = async () =>
        (
          await prisma.interviewSession.findMany({
            where: { formTemplateId, id: { not: other } },
          })
        ).map((m) => m.id);
      // Stopped between making it and saving the answer a retry is given.
      failing.reply = true;
      expect((await begin()).status).toBe(500);
      expect(failing.reply).toBe(false);
      expect(await made()).toEqual([]);

      const { sessionId, session } = await (await begin()).json();
      expect(session).toMatchObject({ id: sessionId, userId: ids.user, status: "STARTED", responses: [] });
      const again = await (await begin()).json();
      // The time it is timed from is when it was made, not when it was asked again.
      expect(again).toMatchObject({ sessionId, session: { startedAt: session.startedAt } });
      expect(Date.parse(session.startedAt)).toBeGreaterThan(0);
      expect(await made()).toEqual([sessionId]);
    });

    it("saves how many were asked and answered when it is finished without an answer", async () => {
      const { id } = await start({ ...bothAnswered, totalQuestionsAsked: 9, totalAnswersGiven: 0 });
      expect((await (await patch(id, { status: "COMPLETED" })).json()).session).toMatchObject({
        status: "COMPLETED", responses: [{ questionId: q1.id }, { questionId: q2.id }],
      });
      expect(await read(id)).toMatchObject({ totalQuestionsAsked: 2, totalAnswersGiven: 2 });
    });

    it("waits for the last thing typed, and gives back what every page has saved", async () => {
      const { id } = await start();
      await send(id, q1.id, "clean_water");
      const answer = (body: object) =>
        answerQuestion(post("/api/forms/interview/answer", { sessionId: id, ...body }));
      const last = await (await answer({ questionId: q2.id, answer: "lt_12h", moreToSave: true })).json();
      expect(last).toMatchObject({
        sessionStatus: "IN_PROGRESS",
        session: { responses: [{ questionId: q1.id, answer: "clean_water" }, { questionId: q2.id, answer: "lt_12h" }] },
      });
      expect((await read(id)).completedAt).toBeNull();
      const followUp = { questionId: "ai-suggestion-9", followUpQuestion: "Any smell?", answer: "No" };
      expect(await (await answer(followUp)).json()).toMatchObject({ session: { status: "COMPLETED" } });
      // Its id belongs to the words it was asked in.
      expect((await answer({ ...followUp, followUpQuestion: "Any injuries?" })).status).toBe(422);
      expect((await read(id)).responses.find((r) => r.questionId === followUp.questionId)?.questionText)
        .toBe("AI follow-up: Any smell?");
    });

    it("is not finished by an answer said again while another page has more to save", async () => {
      const { id } = await start();
      const answer = (body: object) =>
        answerQuestion(post("/api/forms/interview/answer", { sessionId: id, ...body }));
      await answer({ questionId: q1.id, answer: "clean_water" });
      await answer({ questionId: q2.id, answer: "lt_12h", moreToSave: true });
      expect(await (await answer({ questionId: q1.id, answer: "clean_water" })).json()).toMatchObject({
        totalAnswered: 2, sessionStatus: "IN_PROGRESS",
      });
      expect((await read(id)).completedAt).toBeNull();
      expect((await patch(id, { status: "COMPLETED" })).status).toBe(200);
    });

    it("does not stay finished on an older interview's last open question while there is more to save", async () => {
      const older = { status: "COMPLETED" as const, completedAt: new Date("2026-01-01") };
      const { id } = await start({ ...older, answers: JSON.stringify({ [q1.id]: "clean_water" }) });
      const answer = (moreToSave: boolean) =>
        answerQuestion(post("/api/forms/interview/answer", {
          sessionId: id, questionId: q2.id, answer: "lt_12h", moreToSave,
        }));
      expect(await (await answer(true)).json()).toMatchObject({ totalAnswered: 2, sessionStatus: "IN_PROGRESS" });
      expect(await read(id)).toMatchObject({ status: "IN_PROGRESS", completedAt: null });
      expect((await patch(id, { status: "COMPLETED" })).status).toBe(200);
      const whole = await start({ ...older, ...bothAnswered });
      const corrected = await answerQuestion(post("/api/forms/interview/answer", {
        sessionId: whole.id, questionId: q1.id, answer: "grey_water", replaces: "interview", moreToSave: true,
      }));
      expect(await corrected.json()).toMatchObject({ sessionStatus: "COMPLETED" });
    });

    it("changes nothing of an older finished interview when an answer is said again", async () => {
      const completedAt = new Date("2026-01-01");
      const { id } = await start({
        status: "COMPLETED", completedAt, answers: JSON.stringify({ [q1.id]: "clean_water" }),
      });
      expect(await (await send(id, q1.id, "clean_water")).json()).toMatchObject({
        sessionStatus: "COMPLETED", session: { completedAt: completedAt.toISOString() },
      });
      expect(await read(id)).toMatchObject({ status: "COMPLETED", completedAt });
    });

    it("lets a yes put right a saved one that is no answer", async () => {
      const { id } = await start({
        ...asking("q10_electrical_affected"), answers: JSON.stringify({ q10_electrical_affected: "true" }),
      });
      expect(await (await send(id, "q10_electrical_affected", "yes", "interview")).json()).toMatchObject({
        totalAnswered: 1, sessionStatus: "COMPLETED",
      });
      expect(JSON.parse((await read(id)).answers!)).toEqual({ q10_electrical_affected: "yes" });
    });

    it("says how long it takes with the business's own questions in it", async () => {
      const own = Array.from({ length: 30 }, (_, i) => `${S}-many-${i}`);
      await prisma.interviewQuestion.createMany({
        data: own.map((id) => ({
          id, text: "Gate code?", type: "TEXT" as const, standardsJustification: "Test question", fieldMappings: "[]",
        })),
      });
      const { id } = await start(asking(q1.id, ...own));
      const { formTemplateId } = await read(id);
      expect(
        await (await startInterview(post("/api/forms/interview/start", { formTemplateId, resumeSessionId: id }))).json(),
      ).toMatchObject({ totalQuestions: 31, estimatedDuration: 13 });
      // The same wherever it is shown.
      expect(await open(id)).toMatchObject({ estimatedTimeMinutes: 13 });
      const { sessions } = await (
        await listInterviews(new NextRequest("http://localhost/api/interviews?limit=100"))
      ).json();
      expect(sessions.find((s: { id: string }) => s.id === id)).toMatchObject({ estimatedTimeMinutes: 13 });
    });

    it("counts a question that was withdrawn the same way wherever it is counted", async () => {
      const own = `${S}-withdrawn`;
      await prisma.interviewQuestion.create({
        data: { id: own, text: "Gate code?", type: "TEXT", standardsJustification: "Test question", fieldMappings: "[]" },
      });
      const { id } = await start({
        ...asking(q1.id, q2.id, own), answers: JSON.stringify({ [q1.id]: "clean_water", [own]: "1234" }),
      });
      const carryOn = async () => {
        const { formTemplateId } = await read(id);
        return (await startInterview(post("/api/forms/interview/start", { formTemplateId, resumeSessionId: id }))).json();
      };
      expect((await carryOn()).session.progress).toMatchObject({ answered: 2, total: 3 });
      await prisma.interviewQuestion.update({ where: { id: own }, data: { isActive: false } });
      const opened = await carryOn();
      expect(opened.totalQuestions).toBe(2);
      expect(Object.values(opened.tieredQuestions).flat()).toHaveLength(2);
      expect(opened.session.progress).toMatchObject({ answered: 1, total: 2, percentage: 50 });
      expect(opened.session.asks).toEqual([q1.id, q2.id]);
      expect(await open(id)).toMatchObject({ totalAnswersGiven: 1, totalQuestionsAsked: 2, unanswered: 1 });
      const { sessions } = await (
        await listInterviews(new NextRequest("http://localhost/api/interviews?limit=100"))
      ).json();
      const listed = sessions.find((s: { id: string }) => s.id === id);
      expect(listed).toMatchObject({ totalAnswersGiven: 1, totalQuestionsAsked: 2 });
      for (const unsent of ["answers", "responses", "standardsReferences"]) {
        expect(listed).not.toHaveProperty(unsent);
      }
      // Its words were never saved with the answer.
      expect((await open(id)).responses.at(-1)).toMatchObject({
        questionText: "A question that is no longer asked", answer: "1234",
      });
      expect(await (await send(id, q2.id, "lt_12h")).json()).toMatchObject({ totalAnswered: 2, totalQuestions: 2 });
    });

    it("takes no answer to a question withdrawn while the answer waited, nor asks it", async () => {
      const own = `${S}-waited`;
      await prisma.interviewQuestion.create({
        data: { id: own, text: "Gate code?", type: "TEXT", standardsJustification: "Test question", fieldMappings: "[]" },
      });
      const { id, formTemplateId } = await start(asking(q1.id, own));
      let waiting: Promise<Response>[] = [];
      await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "InterviewSession" WHERE "id" = ${id} FOR UPDATE`;
        waiting = [send(id, own, "1234")];
        await waitingFor('%"InterviewSession"%FOR UPDATE%', 1);
        await tx.interviewQuestion.update({ where: { id: own }, data: { isActive: false } });
      }, { timeout: 15_000 });
      const late = await waiting[0];
      expect(late.status).toBe(422);
      expect((await late.json()).session.asks).toEqual([q1.id]);
      expect((await read(id)).answers).toBeNull();

      // Withdrawn between the two looks a page that carries on takes.
      await prisma.interviewQuestion.update({ where: { id: own }, data: { isActive: true } });
      const template = vi.spyOn(prisma.formTemplate, "findFirst").mockImplementationOnce((async () => {
        await prisma.interviewQuestion.update({ where: { id: own }, data: { isActive: false } });
        return { id: formTemplateId };
      }) as never);
      const opened = await (
        await startInterview(post("/api/forms/interview/start", { formTemplateId, resumeSessionId: id }))
      ).json();
      template.mockRestore();
      expect(opened.totalQuestions).toBe(1);
      expect(Object.values(opened.tieredQuestions).flat()).toMatchObject([{ id: q1.id }]);
      expect(opened.session.own).toEqual([]);

      // Brought back, it comes with what the page needs to ask it.
      await prisma.interviewQuestion.update({ where: { id: own }, data: { isActive: true } });
      expect((await (await send(id, q1.id, "clean_water")).json()).session.own).toMatchObject([
        { id: own, text: "Gate code?", type: "text" },
      ]);
    });

    it("leaves one that was abandoned as it was when its only question goes", async () => {
      const own = `${S}-only`;
      await prisma.interviewQuestion.create({
        data: { id: own, text: "Gate code?", type: "TEXT", standardsJustification: "Test question", fieldMappings: "[]" },
      });
      const { id, formTemplateId } = await start({ ...asking(own), status: "ABANDONED", abandonedAt: new Date() });
      const before = await read(id);
      const template = vi.spyOn(prisma.formTemplate, "findFirst").mockImplementationOnce((async () => {
        await prisma.interviewQuestion.update({ where: { id: own }, data: { isActive: false } });
        return { id: formTemplateId };
      }) as never);
      const res = await startInterview(
        post("/api/forms/interview/start", { formTemplateId, resumeSessionId: id }),
      );
      template.mockRestore();
      expect(res.status).toBe(422);
      expect(await read(id)).toEqual(before);
    });

    it.each(["true", null])("answers 400 when it is not told plainly whether there is more to save: %j", async (moreToSave) => {
      const { id } = await start();
      const res = await answerQuestion(
        post("/api/forms/interview/answer", {
          sessionId: id, questionId: q1.id, answer: "clean_water", moreToSave,
        }),
      );
      expect(res.status).toBe(400);
    });

    it("leaves a saved yes as it was when it is said again another way", async () => {
      const { id } = await start({
        ...asking("q10_electrical_affected"), answers: JSON.stringify({ q10_electrical_affected: true }),
      });
      expect((await send(id, "q10_electrical_affected", "yes")).status).toBe(200);
      const after = await read(id);
      expect(JSON.parse(after.answers!)).toEqual({ q10_electrical_affected: true });
      expect(after.responses).toMatchObject([{ answerValue: "true" }]);
    });

    it("waits for an answer that is no answer to its question to be corrected", async () => {
      const { id } = await start({
        ...asking(q1.id, "q5_temperature"),
        answers: JSON.stringify({ [q1.id]: "clean_water", q5_temperature: 4000 }),
      });
      expect((await patch(id, { status: "COMPLETED" })).status).toBe(409);
      expect(await (await send(id, "q5_temperature", 20, "interview")).json()).toMatchObject({
        totalAnswered: 2, sessionStatus: "COMPLETED",
      });
    });

    it("waits for a question of the business's own while it is in use", async () => {
      const own = `${S}-own`;
      await prisma.interviewQuestion.create({
        data: { id: own, text: "Gate code?", type: "TEXT", standardsJustification: "Test question", fieldMappings: "[]" },
      });
      const { id } = await start(asking(q1.id, own));
      expect(await (await send(id, q1.id, "clean_water")).json()).toMatchObject({
        totalAnswered: 1, totalQuestions: 2, sessionStatus: "IN_PROGRESS",
      });
      // It is waited for, so it is asked.
      const { formTemplateId } = await read(id);
      const { tieredQuestions } = await (
        await startInterview(post("/api/forms/interview/start", { formTemplateId, resumeSessionId: id }))
      ).json();
      expect(tieredQuestions.tier4).toMatchObject([{ id: own, text: "Gate code?", type: "text" }]);
      await prisma.interviewQuestion.update({ where: { id: own }, data: { isActive: false } });
      expect((await patch(id, { status: "COMPLETED" })).status).toBe(200);
    });

    it.each(["MOULD_REMEDIATION", "MOLD"])("does not ask a %s job where the water came from", async (jobType) => {
      const { formTemplateId } = await start();
      const { questions } = await (
        await startInterview(post("/api/forms/interview/start", { formTemplateId, jobType }))
      ).json();
      expect(questions.map((q: { id: string }) => q.id)).not.toContain(q1.id);
    });

    it("starts none for a form that is archived meanwhile", async () => {
      const { formTemplateId } = await start();
      let begun: Promise<Response>;
      await prisma.$transaction(async (tx) => {
        await tx.formTemplate.update({ where: { id: formTemplateId }, data: { isActive: false } });
        begun = startInterview(post("/api/forms/interview/start", { formTemplateId }));
        await waitingFor('%"FormTemplate"%FOR SHARE%', 1);
      }, { timeout: 15_000 });
      expect((await begun!).status).toBe(404);
      expect(await prisma.interviewSession.count({ where: { formTemplateId } })).toBe(1);
    });

    it("goes by whose it is once its turn comes", async () => {
      const { organizationId } = await prisma.user.findUniqueOrThrow({ where: { id: ids.user } });
      const owner = ids.user;
      const worker = await prisma.user.create({ data: { email: `${S}-worker@test.local`, organizationId } });
      try {
        const { id } = await start({ ...bothAnswered, userId: worker.id });
        ids.user = worker.id;
        let waiting: Promise<Response>[] = [];
        await prisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT "id" FROM "InterviewSession" WHERE "id" = ${id} FOR UPDATE`;
          waiting = [send(id, q1.id, "grey_water", "interview"), patch(id, { status: "COMPLETED" })];
          await waitingFor('%"InterviewSession"%FOR UPDATE%', 2);
          await prisma.user.update({
            where: { id: worker.id },
            data: { organizationId: null, organizationLeftId: organizationId, organizationLeftAt: new Date() },
          });
        }, { timeout: 15_000 });
        expect((await Promise.all(waiting)).map((r) => r.status)).toEqual([404, 404]);
        expect(await read(id)).toMatchObject({ status: "STARTED", answers: bothAnswered.answers });
      } finally {
        ids.user = owner;
        await prisma.user.delete({ where: { id: worker.id } });
      }
    });

    it.each(["[1,2]", "null", '"text"', "not json"])(
      "takes an answer when what is stored is %s",
      async (answers) => {
        const { id } = await start({ answers });
        expect((await send(id, q2.id, "lt_12h")).status).toBe(200);
        expect(JSON.parse((await read(id)).answers!)).toEqual({ [q2.id]: "lt_12h" });
      },
    );

    it("answers 400 to a body that is not an answer", async () => {
      const res = await answerQuestion(post("/api/forms/interview/answer", null));
      expect(res.status).toBe(400);
    });
  });

  it("leaves a hazard to confirm again when saving it fails, and records it once", async () => {
    const inspection = await prisma.inspection.create({
      data: {
        userId: ids.user,
        inspectionNumber: S,
        propertyAddress: "1 Example St",
        propertyPostcode: "4000",
      },
    });
    const teacher = await prisma.liveTeacherSession.create({
      data: {
        userId: ids.user,
        inspectionId: inspection.id,
        jurisdiction: "AU",
        deviceOs: "web",
      },
    });
    const proposal = await prisma.teacherToolCall.create({
      data: {
        sessionId: teacher.id,
        toolName: "flag_whs_hazard",
        args: { hazardType: "asbestos", severity: "HIGH" },
        result: { proposed: true },
      },
    });
    const send = () =>
      confirmHazard(
        post("/api/live-teacher/hazard/confirm", { toolCallId: proposal.id }),
      );

    // The claim is made, then the write fails.
    failing.incident = true;
    expect((await send()).status).toBe(500);
    failing.incident = false;
    const untouched = await prisma.teacherToolCall.findUniqueOrThrow({
      where: { id: proposal.id },
    });
    expect(untouched.result).toEqual({ proposed: true });

    // Nor is it saved for someone who loses the job while they wait their turn.
    const other = await prisma.user.create({ data: { email: `${S}-taker@test.local` } });
    const job = { where: { id: inspection.id } };
    let waiting: Promise<Response>;
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`whs-incident:${inspection.id}`}, 0))`;
      waiting = send();
      await waitingFor("%pg_advisory_xact_lock%", 1);
      await prisma.inspection.update({ ...job, data: { userId: other.id } });
    }, { timeout: 15_000 });
    expect((await waiting!).status).toBe(404);
    expect(await prisma.wHSIncident.count({ where: { inspectionId: inspection.id } })).toBe(0);
    await prisma.inspection.update({ ...job, data: { userId: ids.user } });
    await prisma.user.delete({ where: { id: other.id } });

    // Every tap is told about the same incident, whichever one recorded it.
    const sent = await Promise.all([send(), send(), send()]);
    expect(sent.map((r) => r.status).sort()).toEqual([200, 200, 201]);
    const told = await Promise.all(sent.map((r) => r.json()));
    expect(new Set(told.map((b) => b.data.incidentId)).size).toBe(1);
    expect(told[0].data.hazard).toEqual({ hazardType: "asbestos", severity: "HIGH", location: null });
    // Corrected since, so that is what a late tap is told.
    await prisma.wHSIncident.update({
      where: { id: told[0].data.incidentId },
      data: { severity: "CRITICAL", location: "Roof" },
    });
    const again = await send();
    expect(again.status).toBe(200);

    const incidents = await prisma.wHSIncident.findMany({
      where: { userId: ids.user },
    });
    expect(incidents).toHaveLength(1);
    expect((await again.json()).data).toEqual({
      incidentId: incidents[0].id,
      hazard: { hazardType: "asbestos", severity: "CRITICAL", location: "Roof" },
    });
  });
});
