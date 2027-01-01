import {
  lastSignOut,
  readUnsaved,
  UNSAVED_PREFIX,
  writeUnsaved,
} from "@/lib/interview/device-copies";
import { isUnsaved, type FollowUp } from "./AISuggestedQuestion";
import type { AnswerDraft } from "./QuestionCard";

/** Something entered on a card and not saved, and the saved answer it was entered over. */
export interface UnsavedAnswer extends AnswerDraft {
  seen: string | null;
  /** What was asked, for when the question is no longer there to say. */
  asked?: string;
  /** It was sent, and what became of it is not known. */
  sent?: boolean;
  /** It is the saved answer itself, put on the card to be corrected. */
  asSaved?: boolean;
  /** New each time it is changed, so the same words typed again are not the same edit. */
  edit: string;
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

const nameOf = ({ id, userId }: Whose) => `${UNSAVED_PREFIX}${userId}:${id}`;

/** What was kept before edits were marked has none, and that is the same one. */
const marked = <T extends { edit: string }>(kept: T): T => ({ ...kept, edit: kept.edit ?? "" });

/**
 * Whether it was kept since the last sign-out. One kept before sign-outs had
 * names has a time instead, and so does the last sign-out if that was earlier.
 */
function keptSince(kept: { after?: string; at?: number }): boolean {
  const last = lastSignOut();
  return kept.after === undefined ? (kept.at ?? 0) >= Number(last) : kept.after === last;
}

/**
 * What was entered and not saved, kept for this person and this interview until
 * it is saved or dismissed, so that leaving the page does not lose it.
 */
export const unsavedAnswers = {
  read(whose: Whose): Unsaved {
    try {
      const kept = JSON.parse(readUnsaved(nameOf(whose)) ?? "null");
      if (kept && !keptSince(kept)) {
        writeUnsaved(nameOf(whose), null);
        return { answers: new Map(), followUp: null };
      }
      const answers: [string, UnsavedAnswer][] = Array.isArray(kept?.answers) ? kept.answers : [];
      return {
        answers: new Map(answers.map(([id, draft]) => [id, marked(draft)])),
        followUp: typeof kept?.followUp?.text === "string" ? marked(kept.followUp) : null,
      };
    } catch {
      return { answers: new Map(), followUp: null };
    }
  },

  /**
   * Gives whether it would outlast a reload. When this device has no room for
   * it, or storage is switched off, only the open page has it.
   */
  write(whose: Whose, { answers, followUp }: Unsaved): boolean {
    const typed = isUnsaved(followUp) ? { ...followUp, saving: false } : null;
    return writeUnsaved(
      nameOf(whose),
      answers.size === 0 && !typed
        ? null
        : JSON.stringify({ after: lastSignOut(), answers: [...answers], followUp: typed }),
    );
  },

  /**
   * An answer was saved after its page was left. Only that edit goes: the
   * interview can be open again by now, with something newer typed.
   */
  saved(whose: Whose, questionId: string, edit: string) {
    const kept = unsavedAnswers.read(whose);
    if (kept.answers.get(questionId)?.edit === edit) kept.answers.delete(questionId);
    if (kept.followUp && questionId.endsWith(kept.followUp.id) && kept.followUp.edit === edit) {
      kept.followUp = null;
    }
    unsavedAnswers.write(whose, kept);
  },

  /** The edits waiting now, to say later which ones were there. */
  edits(whose: Whose): Set<string> {
    return new Set([...unsavedAnswers.read(whose).answers.values()].map((draft) => draft.edit));
  },

  /**
   * The interview is saved as finished. What had been typed by then for a
   * question that no longer applies has no more use. Anything typed for one
   * that does, or since it was sent to be finished, is kept.
   */
  finished(interview: Whose & { responses?: { questionId: string }[] }, before: Set<string>) {
    const kept = unsavedAnswers.read(interview);
    const applies = new Set(interview.responses?.map((r) => r.questionId));
    for (const [questionId, { edit }] of kept.answers) {
      if (!applies.has(questionId) && before.has(edit)) kept.answers.delete(questionId);
    }
    unsavedAnswers.write(interview, kept);
  },
};
