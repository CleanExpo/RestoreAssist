import { isQuestionShown } from "./conditions";
import { INTERVIEW_QUESTION_LIBRARY } from "./question-templates";

/**
 * The answers kept on an interview, by question id. Anything else found in the
 * column is not a set of answers, and reads as none.
 */
export function savedAnswers(
  stored: string | null | undefined,
): Record<string, unknown> {
  if (!stored) return {};
  try {
    const parsed: unknown = JSON.parse(stored);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? { ...parsed }
      : {};
  } catch {
    return {};
  }
}

/**
 * The questions an interview was made of, from the question to standards list
 * saved when it started. Null for one started before that was saved.
 */
export function askedQuestions(stored: string | null): Set<string> | null {
  const ids = Object.keys(savedAnswers(stored));
  return ids.length > 0 ? new Set(ids) : null;
}

/** What an accepted AI follow-up is saved under. It is not one of the questions. */
export const FOLLOW_UP_ID = /^ai-suggestion-[\w-]{1,100}$/;

interface SavedResponse {
  questionId: string;
  answerValue: string | null;
}

/** An answer as it was given. Text is kept as it is, anything else as JSON. */
export function parseAnswer(stored: string | null): unknown {
  if (stored === null) return null;
  try {
    return JSON.parse(stored);
  } catch {
    return stored;
  }
}

export interface InterviewProgress {
  answered: number;
  total: number;
  /** From 0 to 100. */
  percentage: number;
  finished: boolean;
}

/**
 * How far through an interview someone is. A question the answers rule out is
 * never asked, so it is not waited for. Older interviews can hold an answer
 * with no response saved, or several responses to one question, and did not
 * save which questions they asked.
 */
export function interviewProgress(interview: {
  answers: Record<string, unknown>;
  responses: SavedResponse[];
  standardsReferences: string | null;
  totalQuestionsAsked: number;
}): InterviewProgress {
  const answers = new Map<string, unknown>(
    interview.responses
      .filter(({ questionId }) => !FOLLOW_UP_ID.test(questionId))
      .map((saved) => [saved.questionId, parseAnswer(saved.answerValue)]),
  );
  for (const [id, answer] of Object.entries(interview.answers)) {
    answers.set(id, answer);
  }

  const asked = askedQuestions(interview.standardsReferences);
  let answered = answers.size;
  let total = interview.totalQuestionsAsked > 0 ? interview.totalQuestionsAsked : 25;
  if (asked) {
    const conditional = new Map(INTERVIEW_QUESTION_LIBRARY.map((q) => [q.id, q]));
    const shown = [...asked].filter((id) =>
      isQuestionShown(conditional.get(id) ?? {}, (field) => answers.get(field)),
    );
    answered = shown.filter((id) => answers.has(id)).length;
    total = shown.length;
  }
  return {
    answered,
    total,
    percentage: total > 0 ? Math.min(100, Math.round((answered / total) * 100)) : 0,
    finished: answered >= total,
  };
}

/**
 * Every answer an interview has, with the ones older interviews kept only on
 * the interview itself, so that opening it again shows all of them.
 */
export function allResponses<T extends SavedResponse>(
  stored: string | null,
  responses: T[],
) {
  const known = new Set(responses.map(({ questionId }) => questionId));
  const text = new Map(INTERVIEW_QUESTION_LIBRARY.map((q) => [q.id, q.text]));
  const only = Object.entries(savedAnswers(stored)).filter(([id]) => !known.has(id));
  return [
    ...responses,
    ...only.map(([questionId, answer]) => ({
      id: questionId,
      questionId,
      questionText: text.get(questionId) ?? "",
      answerValue: JSON.stringify(answer),
      answerType: "TEXT" as const,
      answeredAt: null,
      createdAt: null,
    })),
  ];
}
