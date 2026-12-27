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
import { POST as recordPayment } from "../invoices/[id]/payments/route";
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
    await prisma.user.delete({ where: { id: ids.user } });
    await prisma.formTemplate.deleteMany({ where: { name: S } });
    await prisma.interviewQuestion.deleteMany({ where: { id: { startsWith: S } } });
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
    const sent = await Promise.all([send(), send()]);
    expect(sent.map((r) => r.status)).toContain(201);
    const again = await send();
    expect(again.status).toBe(200);

    const incidents = await prisma.wHSIncident.findMany({
      where: { userId: ids.user },
    });
    expect(incidents).toHaveLength(1);
    expect((await again.json()).data.incidentId).toBe(incidents[0].id);
  });
});
