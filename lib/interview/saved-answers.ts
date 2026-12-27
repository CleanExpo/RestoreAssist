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
 * How many questions have been answered. Older interviews can hold an answer
 * with no response saved, or several responses to one question.
 */
export function answeredCount(
  answers: Record<string, unknown>,
  responses: Array<{ questionId: string }>,
): number {
  return new Set([
    ...Object.keys(answers),
    ...responses.map((response) => response.questionId),
  ]).size;
}

/** How many there are to answer. Older interviews did not save the number. */
export function questionTotal(totalQuestionsAsked: number): number {
  return totalQuestionsAsked > 0 ? totalQuestionsAsked : 25;
}

/** Progress through an interview, from 0 to 100. */
export function interviewProgress(answered: number, total: number): number {
  return Math.min(100, Math.round((answered / total) * 100));
}
