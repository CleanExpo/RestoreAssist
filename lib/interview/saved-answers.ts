import { isAnswered, readAnswer } from "./answer-value";
import { isQuestionShown } from "./conditions";
import { INTERVIEW_QUESTION_LIBRARY } from "./question-templates";

const LIBRARY = new Map(INTERVIEW_QUESTION_LIBRARY.map((q) => [q.id, q]));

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
  id: string;
  questionId: string;
  questionText: string;
  answerValue: string | null;
  answerType: string;
  answeredAt: Date;
}

/** One question's answer, once, whatever an older interview kept of it. */
export interface CurrentAnswer {
  questionId: string;
  questionText: string;
  answerType: string;
  answer: unknown;
  answeredAt: Date | null;
  /** Changes each time the answer does. A correction says which one it replaces. */
  revision: string;
}

/**
 * Every answer an interview has, one to a question. The interview's own copy is
 * the newest, so it wins. Older interviews can hold an answer with no response
 * saved, or several responses to one question.
 */
export function currentAnswers(
  stored: string | null,
  responses: SavedResponse[],
): Map<string, CurrentAnswer> {
  const found = new Map<string, CurrentAnswer>();
  const oldestFirst = [...responses].sort(
    (a, b) => a.answeredAt.getTime() - b.answeredAt.getTime(),
  );
  for (const saved of oldestFirst) {
    found.set(saved.questionId, {
      questionId: saved.questionId,
      questionText: saved.questionText,
      answerType: saved.answerType,
      answer: readAnswer(saved.answerValue, saved.answerType),
      answeredAt: saved.answeredAt,
      revision: saved.id,
    });
  }
  for (const [questionId, answer] of Object.entries(savedAnswers(stored))) {
    const question = LIBRARY.get(questionId);
    found.set(questionId, {
      questionId,
      questionText: question?.text ?? "",
      answerType: question?.type.toUpperCase() ?? "TEXT",
      answeredAt: null,
      revision: "interview",
      ...found.get(questionId),
      answer,
    });
  }
  return found;
}

/** Whether a question still applies, given the other answers. */
export function stillApplies(
  questionId: string,
  answers: Map<string, CurrentAnswer>,
): boolean {
  return isQuestionShown(
    LIBRARY.get(questionId) ?? {},
    (field) => answers.get(field)?.answer,
  );
}

export interface InterviewProgress {
  answered: number;
  total: number;
  /** From 0 to 100. */
  percentage: number;
  finished: boolean;
  /** Questions known to be waiting for an answer. Null when which were asked was not saved. */
  open: number | null;
}

/**
 * How far through an interview someone is. A question the answers rule out is
 * never asked, so it is not waited for, and nor is one that has since been
 * withdrawn. Older interviews did not save which questions they asked.
 */
export function interviewProgress(
  interview: { standardsReferences: string | null; totalQuestionsAsked: number },
  answers: Map<string, CurrentAnswer>,
): InterviewProgress {
  const given = [...answers.values()]
    .filter(({ questionId, answer }) => !FOLLOW_UP_ID.test(questionId) && isAnswered(answer))
    .map(({ questionId }) => questionId);
  const has = new Set(given);

  const asked = askedQuestions(interview.standardsReferences);
  let answered = has.size;
  let total = interview.totalQuestionsAsked > 0 ? interview.totalQuestionsAsked : 25;
  if (asked) {
    const waited = [...asked].filter(
      (id) => has.has(id) || LIBRARY.has(id),
    ).filter((id) => stillApplies(id, answers));
    answered = waited.filter((id) => has.has(id)).length;
    total = waited.length;
  }
  return {
    answered,
    total,
    percentage: total > 0 ? Math.min(100, Math.round((answered / total) * 100)) : 0,
    finished: answered >= total,
    open: asked ? total - answered : null,
  };
}
