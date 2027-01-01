import { answerProblem, isAnswered, readAnswer } from "./answer-value";
import { isQuestionShown, sameAnswerTo } from "./conditions";
import { QuestionGenerationEngine } from "./question-generation-engine";
import { INTERVIEW_QUESTION_LIBRARY } from "./question-templates";
import type { Question, SubscriptionTier } from "./types";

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

/**
 * The fields read from an interview's answers. The page's safety copy of the
 * answers is kept in the same column, and is not one of them.
 */
export function extractedFields(
  stored: string | null | undefined,
): Record<string, unknown> {
  const { __autosave: _copy, ...fields } = savedAnswers(stored);
  return fields;
}

/** The part of an interview that says which questions it asks. */
export interface InterviewMakeup {
  standardsReferences: string | null;
  totalQuestionsAsked: number;
  userTierLevel: string;
  /** The business's own questions it asks that are still in use, by id. */
  ownQuestions?: ReadonlyMap<string, AskedQuestion>;
}

export type AskedQuestion = Pick<Question, "text" | "type" | "options" | "range">;

/** The business's own questions as the page asks them, after all the others. */
export function ownAsPageAsks(own?: ReadonlyMap<string, AskedQuestion>): Question[] {
  return [...(own ?? [])].map(([id, question], i) => ({
    id,
    ...question,
    sequenceNumber: 1_000 + i,
    standardsReference: [],
    standardsJustification: "",
    fieldMappings: [],
  }));
}

/** Whether a question is still asked: a standard one, or the business's own in use. */
export const inUse = (id: string, own?: { has(id: string): boolean }): boolean =>
  LIBRARY.has(id) || (own?.has(id) ?? false);

/** What is shown for a question whose words were never saved with its answer. */
const NO_LONGER_ASKED = "A question that is no longer asked";

/** The ids an interview asks that are not among the standard questions. */
export function ownQuestionIds(stored: string | null): string[] {
  return [...(askedQuestions(stored) ?? [])].filter((id) => !LIBRARY.has(id));
}

/**
 * The questions of an interview started before they were saved with it. Its
 * plan is on the interview, and the only kind of job with other questions was
 * mould, which leaves out where the water came from. The number asked says
 * which it was. Where that was not kept nothing does, and asking where the
 * water came from once more loses less than never asking it.
 */
function recoverQuestions(
  interview: InterviewMakeup,
  answers: Map<string, CurrentAnswer>,
): Question[] {
  const made = (jobType: string) =>
    QuestionGenerationEngine.generateQuestions({
      formTemplateId: "",
      userId: "",
      jobType,
      userTierLevel: interview.userTierLevel.toLowerCase() as SubscriptionTier,
    }).questions;
  const water = made("WATER_DAMAGE");
  const mould = made("MOLD");
  const answered = [...answers.values()]
    .filter(({ questionId, answer }) => LIBRARY.has(questionId) && isAnswered(answer))
    .map(({ questionId }) => questionId);
  const leftOut = water.filter((q) => !mould.includes(q)).map((q) => q.id);
  const wasMould =
    !answered.some((id) => leftOut.includes(id)) &&
    interview.totalQuestionsAsked === mould.length;
  // Whatever was answered was asked.
  const ids = new Set([...(wasMould ? mould : water).map((q) => q.id), ...answered]);
  return INTERVIEW_QUESTION_LIBRARY.filter((q) => ids.has(q.id));
}

/** What is saved to say which questions an interview asks, and their standards. */
export function questionsRecord(questions: Question[]): string {
  return JSON.stringify(
    Object.fromEntries(questions.map((q) => [q.id, q.standardsReference ?? []])),
  );
}

/** The questions an interview asks, worked out for one that did not save them. */
export function madeOf(
  interview: InterviewMakeup,
  answers: Map<string, CurrentAnswer>,
): { asked: Set<string>; record: string } {
  const asked = askedQuestions(interview.standardsReferences);
  if (asked) return { asked, record: interview.standardsReferences! };
  const questions = recoverQuestions(interview, answers);
  return { asked: new Set(questions.map((q) => q.id)), record: questionsRecord(questions) };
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
    const response = found.get(questionId);
    const type = response?.answerType ?? question?.type.toUpperCase() ?? "TEXT";
    found.set(questionId, {
      questionId,
      questionText: response?.questionText ?? question?.text ?? "",
      answerType: type,
      // A response to an earlier answer does not say when this one was given.
      answeredAt:
        response && sameAnswerTo(type, response.answer, answer) ? response.answeredAt : null,
      revision: response?.revision ?? "interview",
      answer,
    });
  }
  return found;
}

/**
 * An answer that counts. An older interview can hold one that is no answer to
 * its question, such as a reading no instrument gives: it waits to be corrected.
 */
function validAnswer(
  questionId: string,
  answers: Map<string, CurrentAnswer>,
  own?: ReadonlyMap<string, AskedQuestion>,
): unknown {
  const answer = answers.get(questionId)?.answer;
  if (!isAnswered(answer)) return undefined;
  const question = LIBRARY.get(questionId) ?? own?.get(questionId);
  return question && answerProblem(question, answer) ? undefined : answer;
}

/** Whether a question still applies, given the other answers. */
export function stillApplies(
  questionId: string,
  answers: Map<string, CurrentAnswer>,
): boolean {
  return isQuestionShown(
    LIBRARY.get(questionId) ?? {},
    (field) => validAnswer(field, answers),
  );
}

/** About how long an interview takes, by the questions it asks now. */
export function estimatedMinutes(
  interview: InterviewMakeup,
  answers: Map<string, CurrentAnswer>,
): number {
  const asks = [...madeOf(interview, answers).asked].filter((id) =>
    inUse(id, interview.ownQuestions),
  );
  return QuestionGenerationEngine.estimateDuration(asks.length);
}

export interface InterviewProgress {
  answered: number;
  total: number;
  /** From 0 to 100. */
  percentage: number;
  finished: boolean;
  /** The questions waiting for an answer. */
  open: string[];
}

/**
 * How far through an interview someone is. A question the answers rule out is
 * never asked, so it is not waited for, and nor is one that has since been
 * withdrawn. An answer to anything else is kept, and never counted.
 */
export function interviewProgress(
  interview: InterviewMakeup,
  answers: Map<string, CurrentAnswer>,
): InterviewProgress {
  const own = interview.ownQuestions;
  const has = (id: string) => validAnswer(id, answers, own) !== undefined;
  const counted = [...madeOf(interview, answers).asked].filter(
    (id) => inUse(id, own) && stillApplies(id, answers),
  );
  const open = counted.filter((id) => !has(id));
  const total = counted.length;
  const answered = total - open.length;
  return {
    answered,
    total,
    percentage: total > 0 ? Math.round((answered / total) * 100) : 0,
    finished: open.length === 0,
    open,
  };
}

/**
 * An interview as the page takes it: where it is up to, and its answers. Every
 * route that changes one gives this back, read in the same transaction, so what
 * is on the page is never older than what was saved.
 */
export function interviewForPage(interview: InterviewMakeup & {
  id: string;
  userId: string;
  formTemplateId: string;
  reportId: string | null;
  status: string;
  startedAt: Date | null;
  completedAt: Date | null;
  answers: string | null;
  responses: SavedResponse[];
}) {
  const answers = currentAnswers(interview.answers, interview.responses);
  const own = interview.ownQuestions;
  const all = [...answers.values()].map((a) => ({
    ...a,
    questionText: a.questionText || own?.get(a.questionId)?.text || NO_LONGER_ASKED,
  }));
  const { id, userId, formTemplateId, reportId, status, startedAt, completedAt } = interview;
  return {
    id,
    userId,
    formTemplateId,
    reportId,
    status,
    startedAt,
    completedAt,
    progress: interviewProgress(interview, answers),
    // One withdrawn since the page was opened is not asked any more.
    asks: [...madeOf(interview, answers).asked].filter((asked) => inUse(asked, own)),
    // One can be brought back while the page is open, which then has to ask it.
    own: ownAsPageAsks(own),
    estimatedTimeMinutes: estimatedMinutes(interview, answers),
    responses: all.filter((a) => stillApplies(a.questionId, answers)),
    // Answered, then ruled out by a later correction. Kept in case it is
    // corrected back, and never shown as part of the interview.
    ruledOut: all.filter((a) => !stillApplies(a.questionId, answers)),
  };
}
