import { isUnsaved, type FollowUp } from "./AISuggestedQuestion";
import type { AnswerDraft } from "./QuestionCard";

/** Something entered on a card and not saved, and the saved answer it was entered over. */
export interface UnsavedAnswer extends AnswerDraft {
  seen: string | null;
}

interface Unsaved {
  answers: Map<string, UnsavedAnswer>;
  followUp: FollowUp | null;
}

/** An interview, and whose it is. */
interface Whose {
  id: string;
  userId: string;
}

const nameOf = ({ id, userId }: Whose) => `ra-interview-unsaved:${userId}:${id}`;

/**
 * What was entered and not saved, kept for this person and this interview until
 * it is saved or dismissed, so that leaving the page does not lose it.
 */
export const unsavedAnswers = {
  read(whose: Whose): Unsaved {
    try {
      const kept = JSON.parse(window.sessionStorage.getItem(nameOf(whose)) ?? "null");
      return {
        answers: new Map(Array.isArray(kept?.answers) ? kept.answers : []),
        followUp: typeof kept?.followUp?.text === "string" ? kept.followUp : null,
      };
    } catch {
      return { answers: new Map(), followUp: null };
    }
  },

  write(whose: Whose, { answers, followUp }: Unsaved) {
    try {
      const typed = isUnsaved(followUp) ? { ...followUp, saving: false } : null;
      if (answers.size === 0 && !typed) window.sessionStorage.removeItem(nameOf(whose));
      else {
        window.sessionStorage.setItem(
          nameOf(whose),
          JSON.stringify({ answers: [...answers], followUp: typed }),
        );
      }
    } catch {
      // Storage can be switched off. The page keeps it while it is open.
    }
  },

  /**
   * An answer was saved after its page was left. Only that answer goes: the
   * interview can be open again by now, with something newer typed.
   */
  saved(whose: Whose, questionId: string, answer: unknown) {
    const kept = unsavedAnswers.read(whose);
    const same = (other: unknown) => JSON.stringify(other) === JSON.stringify(answer);
    if (same(kept.answers.get(questionId)?.answer)) kept.answers.delete(questionId);
    if (kept.followUp && questionId.endsWith(kept.followUp.id) && same(kept.followUp.text)) {
      kept.followUp = null;
    }
    unsavedAnswers.write(whose, kept);
  },

  /**
   * The interview is saved as finished. What was typed for a question that no
   * longer applies has no more use. Anything typed for one that does is kept.
   */
  finished(interview: Whose & { responses?: { questionId: string }[] }) {
    const kept = unsavedAnswers.read(interview);
    const applies = new Set(interview.responses?.map((r) => r.questionId));
    for (const questionId of kept.answers.keys()) {
      if (!applies.has(questionId)) kept.answers.delete(questionId);
    }
    unsavedAnswers.write(interview, kept);
  },
};
