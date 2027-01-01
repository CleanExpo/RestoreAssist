import { describe, expect, it } from "vitest";
import { answerProblem } from "../answer-value";
import { InterviewFlowEngine } from "../interview-flow-engine";
import { currentAnswers, extractedFields, interviewProgress, madeOf } from "../saved-answers";

const response = (questionId: string, answerValue: string, over: object = {}) => ({
  id: `r-${questionId}`, questionId, questionText: questionId, answerValue,
  answerType: "TEXT", answeredAt: new Date("2026-01-01"), ...over,
});
const older = (over: object = {}) => ({
  standardsReferences: null, totalQuestionsAsked: 0, userTierLevel: "STANDARD", ...over,
});
const asked = (interview: ReturnType<typeof older>, answers: Record<string, unknown>) =>
  [...madeOf(interview, currentAnswers(JSON.stringify(answers), [])).asked];

describe("an interview that did not save which questions it asks", () => {
  it.each([
    ["the number a water job asks", { totalQuestionsAsked: 16 }, {}, true, 16],
    ["the number a mould job asks", { totalQuestionsAsked: 15 }, {}, false, 15],
    ["the number a mould job asks on premium", { totalQuestionsAsked: 19, userTierLevel: "PREMIUM" }, {}, false, 19],
    ["the water question answered", { totalQuestionsAsked: 15 }, { q1_water_source: "clean_water" }, true, 16],
    ["no number kept, though the water question has no answer", {}, { q2_time_since_loss: "lt_12h" }, true, 16],
    ["nothing at all", {}, {}, true, 16],
  ])("goes by %s", (_why, over, answers, water, count) => {
    const ids = asked(older(over), answers);
    expect(ids.includes("q1_water_source")).toBe(water);
    expect(ids).toHaveLength(count);
  });

  it("keeps to its own plan, and to whatever was answered on it", () => {
    expect(asked(older(), {})).not.toContain("q16_occupant_health");
    expect(asked(older(), { q1_water_source: "x", q17_prior_damage: "no" })).toContain("q17_prior_damage");
  });

  it("does not count an answer that is ruled out, or to nothing it asks", () => {
    const answers = currentAnswers(
      JSON.stringify({
        q1_water_source: "clean_water", q3_affected_area: "0_10",
        q7_structural_damage: "yes", q14_contamination_level: "low", withdrawn: "x", "ai-suggestion-1": "x",
      }),
      [],
    );
    const progress = interviewProgress(older(), answers);
    // Asks 16, less q7, q10a and q14.
    expect(progress).toMatchObject({ answered: 2, total: 13, finished: false });
    expect(progress.open).toHaveLength(11);
  });
});

it("asks again for a saved answer that is no answer to its question, and goes by none of it", () => {
  const answers = currentAnswers(
    JSON.stringify({ q3_affected_area: "nonsense", q5_temperature: 900, q6_humidity: 0 }),
    [],
  );
  const { answered, open } = interviewProgress(older(), answers);
  expect(answered).toBe(1);
  expect(open).toEqual(expect.arrayContaining(["q3_affected_area", "q5_temperature"]));
  // It stays there, to be put right.
  expect(answers.get("q5_temperature")?.answer).toBe(900);
});

it("waits for a question of the form's own while it is in use", () => {
  const standardsReferences = JSON.stringify({ q6_humidity: [], own: [] });
  const answers = currentAnswers('{"q6_humidity":50}', []);
  const own = (ids: string[]) => ({
    ...older({ standardsReferences }),
    ownQuestions: new Map(ids.map((id) => [id, { text: "Gate code?", type: "text" as const }])),
  });
  expect(interviewProgress(own(["own"]), answers)).toMatchObject({ total: 2, open: ["own"], finished: false });
  expect(interviewProgress(own([]), answers)).toMatchObject({ total: 1, finished: true });
});

it("does not count or carry over an answer that is blank or ruled out", () => {
  const state = InterviewFlowEngine.restoreSession(
    "s", "u", "t",
    { formTemplateId: "t", userId: "u", userTierLevel: "standard", jobType: "WATER_DAMAGE" },
    {
      q1_water_source: "clean_water", q2_time_since_loss: "lt_12h", q3_affected_area: "0_10",
      q4_materials: ["drywall"], q5_temperature: 20, q6_humidity: 50,
      q7_structural_damage: "yes", q8_affected_contents: "",
    },
    new Date(),
  );
  expect(state.questionsAnsweredCount).toBe(6);
  const ruledOut = state.allQuestions.find((q) => q.id === "q7_structural_damage")!;
  const filled = [...state.autoPopulatedFields.keys()];
  const elsewhere = state.allQuestions
    .filter((q) => q !== ruledOut)
    .flatMap((q) => q.fieldMappings.map((m) => m.formFieldId));
  for (const { formFieldId } of ruledOut.fieldMappings) {
    if (!elsewhere.includes(formFieldId)) expect(filled).not.toContain(formFieldId);
  }
});

it("counts a restored interview the same way, and not a reading that can't be right", () => {
  const restore = (answers: Record<string, unknown>) =>
    InterviewFlowEngine.restoreSession(
      "s", "u", "t",
      { formTemplateId: "t", userId: "u", userTierLevel: "standard", jobType: "WATER_DAMAGE" },
      answers, new Date(),
    );
  const answers: Record<string, unknown> = {};
  for (const q of restore({}).allQuestions) {
    answers[q.id] =
      q.type === "yes_no" ? "no"
      : q.type === "multiple_choice" ? q.options![0].value
      : q.type === "multiselect" ? [q.options![0].value]
      : q.type === "checkbox" ? true
      : q.type === "measurement" ? { value: 20, unit: "percent" }
      : q.type === "numeric" ? 20 : "x";
  }
  const all = restore(answers);
  expect(all.totalQuestionsCount).toBeLessThan(all.allQuestions.length);
  expect(all.progressPercentage).toBe(100);
  expect(InterviewFlowEngine.validateCompletion(all).isComplete).toBe(true);
  const wrong = restore({ ...answers, q5_temperature: 900 });
  expect(wrong.progressPercentage).toBeLessThan(100);
  expect(wrong.currentQuestion?.id).toBe("q5_temperature");
  expect(InterviewFlowEngine.validateCompletion(wrong).missingQuestions.map((q) => q.id)).toEqual(["q5_temperature"]);
});

it("does not date a corrected answer by the one it replaced", () => {
  const answers = currentAnswers('{"q1_water_source":"grey_water","q2_time_since_loss":"lt_12h"}', [
    response("q1_water_source", "clean_water", { answerType: "MULTIPLE_CHOICE" }),
    response("q2_time_since_loss", "lt_12h", { answerType: "MULTIPLE_CHOICE" }),
  ]);
  expect(answers.get("q1_water_source")).toMatchObject({ answer: "grey_water", answeredAt: null });
  expect(answers.get("q2_time_since_loss")?.answeredAt).toEqual(new Date("2026-01-01"));
});

it("leaves the page's copy of the answers out of the fields", () => {
  expect(extractedFields('{"a":1,"__autosave":{}}')).toEqual({ a: 1 });
  expect(extractedFields("not json")).toEqual({});
});

it("takes a zero as an answer, and a blank as none", () => {
  const state = InterviewFlowEngine.restoreSession(
    "s", "u", "t",
    { formTemplateId: "t", userId: "u", userTierLevel: "standard", jobType: "WATER_DAMAGE" },
    {
      q1_water_source: "clean_water", q2_time_since_loss: "lt_12h", q3_affected_area: "0_10",
      q4_materials: ["drywall"], q5_temperature: 0, q6_humidity: "",
    },
    new Date(),
  );
  expect(state.currentQuestion?.id).toBe("q6_humidity");
  const missing = InterviewFlowEngine.validateCompletion(state).missingQuestions.map((q) => q.id);
  expect(missing).not.toContain("q5_temperature");
  expect(missing).toContain("q6_humidity");
  // Ruled out by the area affected.
  expect(missing).not.toContain("q7_structural_damage");
});

it("counts questions again as each answer brings them in or rules them out", () => {
  const state = InterviewFlowEngine.restoreSession(
    "s", "u", "t",
    { formTemplateId: "t", userId: "u", userTierLevel: "standard", jobType: "WATER_DAMAGE" },
    { q1_water_source: "clean_water", q2_time_since_loss: "lt_12h" },
    new Date(),
  );
  const count = () => [state.questionsAnsweredCount, state.totalQuestionsCount];
  const [answered, total] = count();
  expect(state.currentQuestion?.id).toBe("q3_affected_area");
  InterviewFlowEngine.recordAnswer(state, "gt_50");
  expect(count()).toEqual([answered + 1, total + 1]);
  // Answered again, it counts once.
  InterviewFlowEngine.jumpToQuestion(state, "q3_affected_area");
  InterviewFlowEngine.recordAnswer(state, "0_10");
  expect(count()).toEqual([answered + 1, total]);
});

describe("the flow engine", () => {
  const context = {
    formTemplateId: "t", userId: "u", userTierLevel: "standard" as const, jobType: "WATER_DAMAGE",
  };
  const restore = (saved: Record<string, unknown>) =>
    InterviewFlowEngine.restoreSession("s", "u", "t", context, saved, new Date());

  it("counts the same questions when it starts as when it is opened again", () => {
    const started = InterviewFlowEngine.initializeSession("s", "u", "t", context, 10, 99, []);
    expect(started.totalQuestionsCount).toBe(restore({}).totalQuestionsCount);
  });

  it("takes no answer that is none, and is not finished by one", () => {
    const state = restore({});
    const first = state.currentQuestion;
    expect(InterviewFlowEngine.recordAnswer(state, "")).toMatchObject({
      success: false, nextQuestion: first, error: "Choose one of the options.",
    });
    expect(state).toMatchObject({ status: "IN_PROGRESS", currentQuestion: first, questionsAnsweredCount: 0 });
  });

  it("drops what an answer since ruled out had filled in", () => {
    const given = {
      q1_water_source: "clean_water", q2_time_since_loss: "lt_12h", q3_affected_area: "gt_50",
      q4_materials: ["drywall"], q5_temperature: 20, q6_humidity: 50, q7_structural_damage: "yes",
    };
    const state = restore(given);
    expect(state.autoPopulatedFields.has("structuralDamage")).toBe(true);
    InterviewFlowEngine.jumpToQuestion(state, "q3_affected_area");
    InterviewFlowEngine.recordAnswer(state, "0_10");
    expect(Object.fromEntries(state.autoPopulatedFields)).toEqual(
      Object.fromEntries(restore({ ...given, q3_affected_area: "0_10" }).autoPopulatedFields),
    );
    expect(state.autoPopulatedFields.has("structuralDamage")).toBe(false);
  });
});

it("takes spaces for no choice at all", () => {
  expect(answerProblem({ type: "multiple_choice" }, "   ")).toBe("Choose one of the options.");
});
