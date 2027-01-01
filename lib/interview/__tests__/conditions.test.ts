import { describe, expect, it } from "vitest";
import { answerProblem, answerText, readAnswer, storeAnswer } from "../answer-value";
import { isQuestionShown, sameAnswer, sameAnswerTo } from "../conditions";
import { INTERVIEW_QUESTION_LIBRARY } from "../question-templates";

const question = (id: string) => INTERVIEW_QUESTION_LIBRARY.find((q) => q.id === id)!;
const shown = (id: string, field: string, answer: unknown) =>
  isQuestionShown(question(id), (asked) => (asked === field ? answer : undefined));

describe("which questions an answer brings in", () => {
  it.each([
    ["yes", true],
    [true, true],
    ["no", false],
    [false, false],
    ["unsure", false],
    [undefined, false],
  ])("answered %s, asks for the details of a yes: %s", (answer, asked) => {
    expect(shown("q10a_electrical_type", "q10_electrical_affected", answer)).toBe(asked);
    expect(shown("q13a_insurance_company", "q13_insurance_claim", answer)).toBe(asked);
  });

  it.each([
    ["0_10", false],
    ["10_30", true],
    ["30_50", true],
    ["gt_50", true],
  ])("asks about the structure when %s of the property is affected: %s", (area, asked) => {
    expect(question("q3_affected_area").options!.map((o) => o.value)).toContain(area);
    expect(shown("q7_structural_damage", "q3_affected_area", area)).toBe(asked);
  });

  it.each([
    ["gt", 10, false], ["gt", 10.5, true], ["gte", 10, true], ["lt", 10, false], ["lte", 10, true],
    ["lte", "0_10", true], ["lt", "lt_10", true], ["lt", "0_10", false], ["lte", "lt_10", true], ["gt", "", false], ["gt", ["30"], false],
  ])("%s 10, given %j: %s", (operator, answer, met) => {
    const rule = { field: "f", operator: operator as "gt", value: 10 };
    expect(isQuestionShown({ conditionalShows: [rule] }, () => answer)).toBe(met);
  });

  it("knows the same answer sent two ways", () => {
    expect(sameAnswer("yes", true)).toBe(true);
    expect(sameAnswer(["a"], ["a"])).toBe(true);
    expect(sameAnswer("no", "unsure")).toBe(false);
    expect(sameAnswerTo("YES_NO", "yes", true)).toBe(true);
    // Typed words are the words typed.
    expect(sameAnswerTo("text", "yes", "true")).toBe(false);
    expect(sameAnswerTo("text", "yes", "yes")).toBe(true);
  });
});

describe("an answer", () => {
  it.each(INTERVIEW_QUESTION_LIBRARY.map((q) => [q.id, q] as const))(
    "to %s is taken as the card sends it, kept, and read back as it was",
    (_id, q) => {
      const answers: Record<string, unknown[]> = {
        yes_no: ["yes", "no", "unsure"],
        multiple_choice: q.options?.map((o) => o.value) ?? [],
        multiselect: [q.options?.map((o) => o.value)],
        numeric: [0, 21.5],
        text: ["12345678901234567", "null"],
      };
      expect(answers[q.type].length).toBeGreaterThan(0);
      for (const answer of answers[q.type]) {
        expect(answerProblem(q, answer)).toBeNull();
        expect(readAnswer(storeAnswer(answer), q.type.toUpperCase())).toEqual(answer);
      }
      expect(answerProblem(q, q.type === "multiselect" ? [] : "")).toEqual(expect.any(String));
    },
  );

  it("needs both parts of a measurement", () => {
    const q = { type: "measurement" as const };
    expect(answerProblem(q, { value: "20", unit: "celsius" })).toBeNull();
    for (const part of [{ value: "20" }, { unit: "celsius" }, { value: "", unit: "celsius" }, null]) {
      expect(answerProblem(q, part)).toBe("Enter a number and choose its unit.");
    }
  });

  it("has to be one that can be read off a meter, and each choice given once", () => {
    const heat = question("q5_temperature");
    const damp = question("q6_humidity");
    for (const [q, answer] of [
      [heat, 900], [heat, -300], [damp, 101], [damp, -1],
      [{ type: "measurement" as const }, { value: 120, unit: "percent" }],
      [{ type: "measurement" as const }, { value: -1, unit: "meters" }],
    ] as const) {
      expect(answerProblem(q, answer)).toMatch(/^Enter a number from/);
    }
    for (const [q, answer] of [[heat, 0], [heat, -20], [damp, 0], [damp, 100]] as const) {
      expect(answerProblem(q, answer)).toBeNull();
    }
    for (const unit of ["furlongs", "constructor", 5]) {
      expect(answerProblem({ type: "measurement" }, { value: 5, unit })).toMatch(/choose its unit/);
    }
    expect(answerProblem(question("q4_materials"), ["drywall", "drywall"])).toBe("Choose each option once.");
  });

  it("is shown in the words that were chosen", () => {
    expect(answerText("q3_affected_area", "gt_50")).toBe("More than 50% (extensive damage)");
    expect(answerText("q4_materials", ["drywall", "concrete"])).toBe("Drywall, Concrete");
    expect(answerText("q10_electrical_affected", "unsure")).toBe("Unsure");
    expect(answerText("other", { value: "20", unit: "celsius" })).toBe("20 °C");
    expect(answerText("other", "null")).toBe("null");
    expect(answerText("other", "")).toBe("No answer provided");
  });
});
