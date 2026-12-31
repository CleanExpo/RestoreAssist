import { describe, expect, it } from "vitest";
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
    ["the water question answered", {}, { q1_water_source: "clean_water" }, true, 16],
    ["later answers and none to the water question", {}, { q2_time_since_loss: "lt_12h" }, false, 15],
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
