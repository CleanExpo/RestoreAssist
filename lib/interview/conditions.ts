import type { ConditionalShow, Question } from "./types";

function conditionMet(answer: unknown, condition: ConditionalShow): boolean {
  if (answer === undefined || answer === null) return false;

  switch (condition.operator) {
    case "eq":
      return answer === condition.value;
    case "neq":
      return answer !== condition.value;
    case "gt":
      return Number(answer) > Number(condition.value);
    case "lt":
      return Number(answer) < Number(condition.value);
    case "gte":
      return Number(answer) >= Number(condition.value);
    case "lte":
      return Number(answer) <= Number(condition.value);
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
