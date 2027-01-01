import type { ConditionalShow, Question } from "./types";

/** Yes and no, however they were sent: the card says "yes", the rules say true. */
function yesOrNo(value: unknown): unknown {
  if (value === "yes" || value === "true") return true;
  if (value === "no" || value === "false") return false;
  return value;
}

/** Whether two answers to a yes or no say the same thing. */
export function sameAnswer(a: unknown, b: unknown): boolean {
  return JSON.stringify(yesOrNo(a)) === JSON.stringify(yesOrNo(b));
}

/**
 * Whether two answers to this kind of question are the same. Only a yes or no
 * can be sent two ways: typed words are compared as they were typed.
 */
export function sameAnswerTo(type: string, a: unknown, b: unknown): boolean {
  return ["yes_no", "checkbox"].includes(type.toLowerCase())
    ? sameAnswer(a, b)
    : JSON.stringify(a) === JSON.stringify(b);
}

/**
 * The lowest and highest number an answer can mean. An option can be a range,
 * such as "30_50" or "gt_50". Its lowest figure belongs to the option before
 * it, so "10_30" is more than 10. "lt_10" stops short of 10, and "0_10" does not.
 */
function bounds(
  answer: unknown,
): { low: number; high: number; range: boolean; under?: boolean } | null {
  if (typeof answer === "string") {
    const between = /^(\d+)_(\d+)$/.exec(answer);
    if (between) return { low: Number(between[1]), high: Number(between[2]), range: true };
    const above = /^gt_(\d+)$/.exec(answer);
    if (above) return { low: Number(above[1]), high: Infinity, range: true };
    const below = /^lt_(\d+)$/.exec(answer);
    if (below) return { low: 0, high: Number(below[1]), range: true, under: true };
    if (answer.trim() === "") return null;
  } else if (typeof answer !== "number") {
    return null;
  }
  const n = Number(answer);
  return Number.isNaN(n) ? null : { low: n, high: n, range: false };
}

function compare(answer: unknown, operator: string, value: unknown): boolean {
  const given = bounds(answer);
  if (!given) return false;
  const limit = Number(value);
  switch (operator) {
    case "gt":
      return given.range ? given.low >= limit : given.low > limit;
    case "gte":
      return given.low >= limit;
    case "lt":
      return given.under ? given.high <= limit : given.high < limit;
    default:
      return given.high <= limit;
  }
}

function conditionMet(answer: unknown, condition: ConditionalShow): boolean {
  if (answer === undefined || answer === null) return false;

  switch (condition.operator) {
    case "eq":
      return sameAnswer(answer, condition.value);
    case "neq":
      return !sameAnswer(answer, condition.value);
    case "gt":
    case "lt":
    case "gte":
    case "lte":
      return compare(answer, condition.operator, condition.value);
    case "includes":
      return Array.isArray(answer) && answer.includes(condition.value);
    case "excludes":
      return Array.isArray(answer) && !answer.includes(condition.value);
    case "contains":
      return String(answer).includes(String(condition.value));
    default:
      return false;
  }
}

/** Whether the answers so far mean this question is asked at all. */
export function isQuestionShown(
  question: Pick<Question, "conditionalShows">,
  answerTo: (questionId: string) => unknown,
): boolean {
  return (question.conditionalShows ?? []).every((condition) =>
    conditionMet(answerTo(condition.field), condition),
  );
}
