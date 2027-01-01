import { describe, expect, it } from "vitest";
import { answerProblem } from "../answer-value";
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

it("takes spaces for no choice at all", () => {
  expect(answerProblem({ type: "multiple_choice" }, "   ")).toBe("Choose one of the options.");
});

it("takes no more typed in than any other answer, where there are no choices to offer", () => {
  const long = "x".repeat(10_001);
  const problem = "Keep the answer under 10,000 characters.";
  expect(answerProblem({ type: "multiple_choice" }, long)).toBe(problem);
  expect(answerProblem({ type: "multiple_choice" }, "x".repeat(10_000))).toBeNull();
  expect(answerProblem({ type: "multiselect" }, [long])).toBe(problem);
  const lines = Array.from({ length: 200 }, (_, i) => String(i).padEnd(60, "x"));
  expect(answerProblem({ type: "multiselect" }, lines)).toBe(problem);
  expect(answerProblem({ type: "multiselect" }, lines.slice(0, 100))).toBeNull();
});
