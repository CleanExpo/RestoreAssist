/**
 * Work a person saves is saved once and saved whole, against a real database:
 * a part payment sent twice, two interview answers sent together, and a hazard
 * whose confirmation fails half way. Mocks cannot show any of these.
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
vi.mock("@/lib/entitlements", () => ({
  requireAddon: async () => ({ allowed: true }),
}));
const closeStaleCheckouts = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@/lib/invoices/checkout-session", () => ({ closeStaleCheckouts }));

import { prisma } from "@/lib/prisma";
import { InterviewAnalyticsService } from "@/lib/forms/analytics";
import { INTERVIEW_QUESTION_LIBRARY } from "@/lib/interview/question-templates";
import { POST as createInvoice } from "../invoices/route";
import { POST as recordPayment } from "../invoices/[id]/payments/route";
import { POST as startInterview } from "../forms/interview/start/route";
import { GET as openInterview, PATCH as changeInterview } from "@/app/api/interviews/[id]/route";
import { POST as answerQuestion } from "../forms/interview/answer/route";
import { POST as confirmHazard } from "../live-teacher/hazard/confirm/route";

const S = `once-${Date.now().toString(36)}`;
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

describe.skipIf(!process.env.DATABASE_URL)("saved once and saved whole", () => {
  beforeAll(async () => {
    const user = await prisma.user.create({
      data: { email: `${S}@test.local`, role: "ADMIN", subscriptionStatus: "ACTIVE" },
    });
    ids.user = user.id;
    // An invoice needs to know which country's GST applies.
    const org = await prisma.organization.create({
      data: { name: S, ownerId: user.id, country: "AU" },
    });
    await prisma.user.update({ where: { id: user.id }, data: { organizationId: org.id } });
  });

  afterAll(async () => {
    if (!ids.user) return;
    await prisma.wHSIncident.deleteMany({ where: { userId: ids.user } });
    await prisma.idempotencyRecord.deleteMany({ where: { scope: ids.user } });
    await prisma.invoicePaymentAllocation.deleteMany({
      where: { payment: { userId: ids.user } },
    });
    await prisma.invoicePayment.deleteMany({ where: { userId: ids.user } });
    await prisma.invoice.deleteMany({ where: { userId: ids.user } });
    await prisma.invoiceSequence.deleteMany({ where: { userId: ids.user } });
    await prisma.user.update({ where: { id: ids.user }, data: { organizationId: null } });
    await prisma.organization.deleteMany({ where: { ownerId: ids.user } });
    await prisma.user.delete({ where: { id: ids.user } });
    await prisma.formTemplate.deleteMany({ where: { name: S } });
    await prisma.interviewQuestion.deleteMany({ where: { id: { startsWith: S } } });
  });

  it("makes one invoice when the same one is sent again after a lost answer", async () => {
    const send = (over: object = {}) =>
      createInvoice(
        post(
          "/api/invoices",
          {
            customerName: "Mock",
            customerEmail: "mock@example.test",
            dueDate: "2026-12-31",
            lineItems: [{ description: "Drying", quantity: 1, unitPrice: 10_000, gstRate: 10 }],
            ...over,
          },
          `${S}-new-invoice`,
        ),
      );
    const first = await send();
    expect(first.status).toBe(201);
    // Saved with the invoice, not afterwards, so nothing is left to be lost.
    expect(first.headers.get("X-RestoreAssist-Idempotency-Completed-In-Transaction")).toBe("true");
    const again = await send();
    expect(again.status).toBe(201);
    expect((await again.json()).invoice.id).toBe((await first.json()).invoice.id);
    expect((await send({ customerName: "Other" })).status).toBe(409);
    expect(await prisma.invoice.count({ where: { userId: ids.user, customerName: "Mock" } })).toBe(1);
  });

  it("records a part payment once when the same one is sent again", async () => {
    const invoice = await prisma.invoice.create({
      data: {
        userId: ids.user,
        invoiceNumber: S,
        status: "SENT",
        customerName: "Mock Customer",
        customerEmail: "mock@example.com",
        invoiceDate: new Date(),
        dueDate: new Date(),
        subtotalExGST: 10_000,
        gstAmount: 1_000,
        totalIncGST: 11_000,
        amountDue: 11_000,
      },
    });
    const send = () =>
      recordPayment(
        post(
          `/api/invoices/${invoice.id}/payments`,
          { amount: 3_000, paymentMethod: "CASH" },
          `${S}-pay`,
        ),
        { params: Promise.resolve({ id: invoice.id }) },
      );
    const first = await send();
    expect(first.status).toBe(201);
    // The answer is kept by the payment's own save, not by a later one.
    const kept = await prisma.idempotencyRecord.findFirstOrThrow({
      where: { scope: ids.user },
    });
    expect(kept.status).toBe("COMPLETE");

    const second = await send();
    expect(second.status).toBe(201);
    expect((await second.json()).payment.id).toBe((await first.json()).payment.id);
    expect(closeStaleCheckouts).toHaveBeenCalledTimes(2);

    const after = await prisma.invoice.findUniqueOrThrow({
      where: { id: invoice.id },
      include: { payments: true },
    });
    expect(after.payments).toHaveLength(1);
    expect(after.amountDue).toBe(8_000);
  });

  it("leaves the invoice's payment pages alone when it no longer belongs to whoever sends a payment again", async () => {
    const invoice = await prisma.invoice.create({
      data: {
        userId: ids.user,
        invoiceNumber: `${S}-moved`,
        status: "SENT",
        customerName: "Mock",
        customerEmail: "mock@example.test",
        dueDate: new Date("2026-12-31"),
        subtotalExGST: 10_000,
        gstAmount: 1_000,
        totalIncGST: 11_000,
        amountDue: 11_000,
      },
    });
    const send = () =>
      recordPayment(
        post(`/api/invoices/${invoice.id}/payments`, { amount: 3_000, paymentMethod: "CASH" }, `${S}-moved-pay`),
        { params: Promise.resolve({ id: invoice.id }) },
      );
    closeStaleCheckouts.mockClear();
    expect((await send()).status).toBe(201);
    expect(closeStaleCheckouts).toHaveBeenCalledTimes(1);
    const other = await prisma.user.create({ data: { email: `${S}-other@test.local` } });
    try {
      await prisma.invoice.update({ where: { id: invoice.id }, data: { userId: other.id } });
      expect((await send()).status).toBe(201);
      expect(closeStaleCheckouts).toHaveBeenCalledTimes(1);
    } finally {
      await prisma.invoice.update({ where: { id: invoice.id }, data: { userId: ids.user } });
      await prisma.user.delete({ where: { id: other.id } });
    }
  });

  it("leaves the payment pages alone when the invoice was made before its maker joined another business", async () => {
    const invoice = await prisma.invoice.create({
      data: {
        userId: ids.user,
        invoiceNumber: `${S}-joined`,
        status: "SENT",
        customerName: "Mock",
        customerEmail: "mock@example.test",
        dueDate: new Date("2026-12-31"),
        subtotalExGST: 10_000,
        gstAmount: 1_000,
        totalIncGST: 11_000,
        amountDue: 11_000,
      },
    });
    const send = () =>
      recordPayment(
        post(`/api/invoices/${invoice.id}/payments`, { amount: 3_000, paymentMethod: "CASH" }, `${S}-joined-pay`),
        { params: Promise.resolve({ id: invoice.id }) },
      );
    closeStaleCheckouts.mockClear();
    expect((await send()).status).toBe(201);
    expect((await send()).status).toBe(201);
    expect(closeStaleCheckouts).toHaveBeenCalledTimes(2);
    const owner = await prisma.user.create({ data: { email: `${S}-owner@test.local` } });
    const business = await prisma.organization.create({ data: { name: S, ownerId: owner.id } });
    try {
      await prisma.user.update({ where: { id: ids.user }, data: { role: "MANAGER", organizationId: business.id } });
      expect((await send()).status).toBe(201);
      expect(closeStaleCheckouts).toHaveBeenCalledTimes(2);
    } finally {
      await prisma.user.update({ where: { id: ids.user }, data: { role: "ADMIN", organizationId: null } });
      await prisma.organization.delete({ where: { id: business.id } });
      await prisma.user.delete({ where: { id: owner.id } });
    }
  });

  it("records a payment once when its answer is too long to keep whole", async () => {
    const invoice = await prisma.invoice.create({
      data: {
        invoiceNumber: `${S}-long`,
        userId: ids.user,
        status: "SENT",
        customerName: "Mock",
        customerEmail: "mock@example.test",
        dueDate: new Date("2026-12-31"),
        subtotalExGST: 10_000,
        gstAmount: 1_000,
        totalIncGST: 11_000,
        amountDue: 11_000,
      },
    });
    const send = () =>
      recordPayment(
        post(
          `/api/invoices/${invoice.id}/payments`,
          { amount: 3_000, paymentMethod: "CASH", notes: "x".repeat(500_001) },
          `${S}-long-pay`,
        ),
        { params: Promise.resolve({ id: invoice.id }) },
      );
    const first = await send();
    const second = await send();
    expect([first.status, second.status]).toEqual([201, 201]);
    const again = await second.json();
    expect(again.payment.id).toBe((await first.json()).payment.id);
    expect(again.invoice).toMatchObject({ amountPaid: 3_000, amountDue: 8_000 });
    expect(await prisma.invoicePayment.count({ where: { invoiceId: invoice.id } })).toBe(1);
  });

  it("records one of two payments sent together from the same balance under different keys", async () => {
    // Two tabs in a browser that cannot take turns each choose their own key.
    const invoice = await prisma.invoice.create({
      data: {
        invoiceNumber: `${S}-tabs`,
        userId: ids.user,
        status: "SENT",
        customerName: "Mock",
        customerEmail: "mock@example.test",
        dueDate: new Date("2026-12-31"),
        subtotalExGST: 10_000,
        gstAmount: 1_000,
        totalIncGST: 11_000,
        amountDue: 11_000,
      },
    });
    const answers = await Promise.all(
      ["one", "two"].map((tab) =>
        recordPayment(
          post(
            `/api/invoices/${invoice.id}/payments`,
            { amount: 3_000, paymentMethod: "CASH", expectedAmountDue: 11_000 },
            `${S}-tab-${tab}`,
          ),
          { params: Promise.resolve({ id: invoice.id }) },
        ),
      ),
    );
    expect(answers.map((a) => a.status).sort()).toEqual([201, 400]);
    const after = await prisma.invoice.findUniqueOrThrow({
      where: { id: invoice.id },
      include: { payments: true },
    });
    expect(after.payments).toHaveLength(1);
    expect(after.amountDue).toBe(8_000);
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
        totalQuestionsAsked: 5,
      },
    });
    const send = (questionId: string | undefined, answer: string) =>
      answerQuestion(
        post("/api/forms/interview/answer", {
          sessionId: interview.id,
          questionId,
          answer,
        }),
      );

    const sent = await Promise.all(questions.map((q) => send(q, "first")));
    expect(sent.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    await send(questions[0], "changed");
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
          ...extra,
        },
      });
    };
    const send = (sessionId: string, questionId: string, answer: unknown) =>
      answerQuestion(
        post("/api/forms/interview/answer", { sessionId, questionId, answer }),
      );
    const read = (id: string) =>
      prisma.interviewSession.findUniqueOrThrow({
        where: { id },
        include: { responses: true },
      });

    it("saves a response to each, and reports one figure for progress and completion", async () => {
      const { id } = await start();
      expect((await (await send(id, q1.id, "clean_water")).json()).progressPercentage).toBe(50);
      const half = await InterviewAnalyticsService.trackSessionCompletion(id, 0, 0, 0);
      expect(half).toMatchObject({ questionsAnswered: 1, completionRate: 50 });
      const saved = await read(id);
      expect(saved.responses).toMatchObject([
        { questionId: q1.id, questionText: q1.text, answerType: q1.type.toUpperCase() },
      ]);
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
      const { id } = await start({ status: "COMPLETED", completedAt: finished });
      await send(id, q1.id, "grey_water");
      expect(await read(id)).toMatchObject({ status: "COMPLETED", completedAt: finished });
      const again = await InterviewAnalyticsService.trackSessionCompletion(id, 0, 0, 0);
      expect(again?.endTime).toEqual(finished);
      expect((await read(id)).completedAt).toEqual(finished);
    });

    it("gives one finishing time to two completions sent together", async () => {
      const { id } = await start();
      const sent = await Promise.all(
        [1, 2, 3].map(() => InterviewAnalyticsService.trackSessionCompletion(id, 0, 0, 0)),
      );
      const { completedAt } = await read(id);
      expect(sent.map((m) => m?.endTime)).toEqual([completedAt, completedAt, completedAt]);
    });

    it("finishes with the last answer, once, and is not reopened by a page left open", async () => {
      const { id } = await start();
      await send(id, q1.id, "clean_water");
      expect((await read(id)).completedAt).toBeNull();
      await send(id, q2.id, "x");
      const { completedAt, status } = await read(id);
      expect(status).toBe("COMPLETED");
      expect(completedAt).toBeInstanceOf(Date);

      const patch = (body: object) =>
        changeInterview(
          new NextRequest(`http://localhost/api/interviews/${id}`, {
            method: "PATCH",
            body: JSON.stringify(body),
          }),
          { params: Promise.resolve({ id }) },
        );
      expect((await patch({ status: "IN_PROGRESS" })).status).toBe(409);
      expect((await patch({ status: "COMPLETED", completedAt: "2030-01-01" })).status).toBe(200);
      expect((await patch({ autoPopulatedFields: { a: 1 } })).status).toBe(200);
      expect(await read(id)).toMatchObject({
        status: "COMPLETED",
        completedAt,
        autoPopulatedFields: '{"a":1}',
      });
    });

    it("keeps one finishing time when two pages finish it together", async () => {
      const { id } = await start();
      const sent = await Promise.all(
        ["2026-12-01", "2026-12-02"].map((completedAt) =>
          changeInterview(
            new NextRequest(`http://localhost/api/interviews/${id}`, {
              method: "PATCH",
              body: JSON.stringify({ status: "COMPLETED", completedAt }),
            }),
            { params: Promise.resolve({ id }) },
          ),
        ),
      );
      expect(sent.map((r) => r.status)).toEqual([200, 200]);
      // One of the two, and the later one does not move it.
      const { completedAt } = await read(id);
      expect([new Date("2026-12-01"), new Date("2026-12-02")]).toContainEqual(completedAt);
      await InterviewAnalyticsService.trackSessionCompletion(id, 0, 0, 0);
      expect((await read(id)).completedAt).toEqual(completedAt);
    });

    it("records an owner's first finished interview once, however it was finished", async () => {
      const event = { userId: ids.user, eventName: "first_interview_completed" };
      await prisma.activationEvent.deleteMany({ where: event });
      const byAnswer = await start({ totalQuestionsAsked: 1 });
      const byService = await start();
      const byPage = await start();
      await Promise.all([
        send(byAnswer.id, q1.id, "x"),
        InterviewAnalyticsService.trackSessionCompletion(byService.id, 0, 0, 0),
        changeInterview(
          new NextRequest(`http://localhost/api/interviews/${byPage.id}`, {
            method: "PATCH",
            body: JSON.stringify({ status: "COMPLETED" }),
          }),
          { params: Promise.resolve({ id: byPage.id }) },
        ),
      ]);
      expect(await prisma.activationEvent.count({ where: event })).toBe(1);
    });

    it("does not wait for a question the answers rule out", async () => {
      const ruledOut = INTERVIEW_QUESTION_LIBRARY.find((q) =>
        q.conditionalShows?.some((c) => c.field === "q13_insurance_claim"),
      )!;
      const asked = JSON.stringify({ q13_insurance_claim: [], [ruledOut.id]: [] });
      const no = await start({ standardsReferences: asked });
      expect(await (await send(no.id, "q13_insurance_claim", false)).json()).toMatchObject({
        totalAnswered: 1,
        totalQuestions: 1,
        progressPercentage: 100,
        sessionStatus: "COMPLETED",
      });
      const yes = await start({ standardsReferences: asked });
      expect(await (await send(yes.id, "q13_insurance_claim", true)).json()).toMatchObject({
        totalAnswered: 1,
        totalQuestions: 2,
        sessionStatus: "IN_PROGRESS",
      });
    });

    it("keeps the newer of two answers when the older one arrives late", async () => {
      const { id } = await start();
      const at = (answer: string, answeredAt: string) =>
        answerQuestion(
          post("/api/forms/interview/answer", { sessionId: id, questionId: q1.id, answer, answeredAt }),
        );
      expect((await at("grey_water", "2026-12-01T00:00:10Z")).status).toBe(200);
      expect((await at("clean_water", "2026-12-01T00:00:05Z")).status).toBe(409);
      const { answers, responses } = await read(id);
      expect(JSON.parse(answers!)).toEqual({ [q1.id]: "grey_water" });
      expect(responses.map((r) => r.answerValue)).toEqual(["grey_water"]);
    });

    it("gives back every answer when opened again, follow-ups and older ones too", async () => {
      const { id } = await start({ answers: JSON.stringify({ [q2.id]: ["a", "b"] }) });
      const res = await answerQuestion(
        post("/api/forms/interview/answer", {
          sessionId: id,
          questionId: "ai-suggestion-1",
          followUpQuestion: "Was the power off?",
          answer: "Yes",
        }),
      );
      // It is not one of the questions, so it does not count as one.
      expect(await res.json()).toMatchObject({ totalAnswered: 1, sessionStatus: "IN_PROGRESS" });
      const opened = await openInterview(new NextRequest(`http://localhost/api/interviews/${id}`), {
        params: Promise.resolve({ id }),
      });
      expect((await opened.json()).session.responses).toMatchObject([
        { questionId: "ai-suggestion-1", questionText: "AI follow-up: Was the power off?", answerValue: "Yes" },
        { questionId: q2.id, questionText: q2.text, answerValue: '["a","b"]' },
      ]);
    });

    it("refuses a standard question this interview did not ask", async () => {
      const { id } = await start({ standardsReferences: JSON.stringify({ [q1.id]: [] }) });
      expect((await send(id, q2.id, "x")).status).toBe(422);
      expect((await send(id, q1.id, "x")).status).toBe(200);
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
    });

    it("counts an answer saved only as a response, and one figure with no number saved", async () => {
      const { id } = await start({ totalQuestionsAsked: 0 });
      await prisma.interviewResponse.create({
        data: { interviewSessionId: id, questionId: q2.id, questionText: "Old", answerType: "TEXT", answerValue: "x" },
      });
      const shown = await (await send(id, q1.id, "x")).json();
      expect(shown).toMatchObject({ totalAnswered: 2, totalQuestions: 25, progressPercentage: 8 });
      const done = await InterviewAnalyticsService.trackSessionCompletion(id, 0, 0, 0);
      expect(done).toMatchObject({ questionsAnswered: 2, completionRate: 8 });
    });

    it.each(["[1,2]", "null", '"text"', "not json"])(
      "takes an answer when what is stored is %s",
      async (answers) => {
        const { id } = await start({ answers });
        expect((await send(id, q2.id, "x")).status).toBe(200);
        expect(JSON.parse((await read(id)).answers!)).toEqual({ [q2.id]: "x" });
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
        // A severity the tool refuses: the claim is made, then the write fails.
        args: { hazardType: "asbestos", severity: "BROKEN" },
        result: { proposed: true },
      },
    });
    const send = () =>
      confirmHazard(
        post("/api/live-teacher/hazard/confirm", { toolCallId: proposal.id }),
      );

    expect((await send()).status).toBeGreaterThanOrEqual(400);
    const untouched = await prisma.teacherToolCall.findUniqueOrThrow({
      where: { id: proposal.id },
    });
    expect(untouched.result).toEqual({ proposed: true });

    await prisma.teacherToolCall.update({
      where: { id: proposal.id },
      data: { args: { hazardType: "asbestos", severity: "HIGH" } },
    });
    // Every tap is told about the same incident, whichever one recorded it.
    const sent = await Promise.all([send(), send(), send()]);
    expect(sent.map((r) => r.status).sort()).toEqual([200, 200, 201]);
    const told = await Promise.all(sent.map((r) => r.json()));
    expect(new Set(told.map((b) => b.data.incidentId)).size).toBe(1);
    const again = await send();
    expect(again.status).toBe(200);

    const incidents = await prisma.wHSIncident.findMany({
      where: { userId: ids.user },
    });
    expect(incidents).toHaveLength(1);
    expect((await again.json()).data.incidentId).toBe(incidents[0].id);
  });
});
