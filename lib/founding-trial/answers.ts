/** The one question on the weekly feedback page, and what each answer stores. */
export const FEEDBACK_ANSWERS = [
  { value: "good", label: "Good", rating: 5 },
  { value: "ok", label: "OK", rating: 3 },
  { value: "bad", label: "Not good", rating: 1 },
  { value: "unused", label: "Haven't used it", rating: null },
] as const;

export type FeedbackAnswer = (typeof FEEDBACK_ANSWERS)[number]["value"];

export const UNUSED_TEXT = "Haven't used RestoreAssist this week";
export const TRIAL_FEEDBACK_PAGE = "trial-feedback";
export const FEEDBACK_TEXT_MAX = 5000;

export function findAnswer(value: unknown) {
  return FEEDBACK_ANSWERS.find((a) => a.value === value) ?? null;
}

/** How a business asked for emails it had turned off. Kept on record. */
export const ASKED_BY = [
  { value: "phone", label: "On the phone" },
  { value: "email", label: "By email" },
  { value: "in_person", label: "In person" },
] as const;
export type AskedBy = (typeof ASKED_BY)[number]["value"];
