import { INTERVIEW_QUESTION_LIBRARY } from "./question-templates";
import type { Question } from "./types";

type AnswerQuestion = Pick<Question, "type" | "options" | "range">;

const MAX_TEXT = 10_000;

const isText = (value: unknown): value is string =>
  typeof value === "string" && value.trim() !== "" && value.length <= MAX_TEXT;

const TOO_LONG = `Keep the answer under ${MAX_TEXT.toLocaleString("en-AU")} characters.`;

const isNumber = (value: unknown): boolean =>
  typeof value === "number"
    ? Number.isFinite(value)
    : typeof value === "string" && /^\s*[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?\s*$/i.test(value) && Number.isFinite(Number(value));

type Range = { min: number; max: number };

/** The units a measurement can be in, and what each can read. */
const UNITS: Record<string, { sign: string; range: Range }> = {
  celsius: { sign: "°C", range: { min: -100, max: 1_500 } },
  fahrenheit: { sign: "°F", range: { min: -148, max: 2_732 } },
  percent: { sign: "%", range: { min: 0, max: 100 } },
  meters: { sign: "m", range: { min: 0, max: 100_000 } },
  feet: { sign: "ft", range: { min: 0, max: 328_084 } },
};

const outside = (value: unknown, range?: Range): string | null =>
  range && (Number(value) < range.min || Number(value) > range.max)
    ? `Enter a number from ${range.min.toLocaleString("en-AU")} to ${range.max.toLocaleString("en-AU")}.`
    : null;

/**
 * What is wrong with an answer to this question, in words for the person who
 * gave it. Null when it is an answer. The card and the server both ask this.
 */
export function answerProblem(question: AnswerQuestion, answer: unknown): string | null {
  const offered = (value: unknown) =>
    typeof value === "string" &&
    value.trim() !== "" &&
    (!question.options?.length || question.options.some((o) => o.value === value));

  // Typed in, where a question has no choices of its own to offer.
  const tooLong =
    !question.options?.length &&
    (typeof answer === "string" ? answer : Array.isArray(answer) ? answer.join("\n") : "")
      .length > MAX_TEXT;

  switch (question.type) {
    case "yes_no":
      return typeof answer === "boolean" ||
        ["yes", "no", "unsure"].includes(answer as string)
        ? null
        : "Choose yes, no or unsure.";
    case "multiple_choice":
      if (!offered(answer)) return "Choose one of the options.";
      return tooLong ? TOO_LONG : null;
    case "multiselect":
      if (!Array.isArray(answer) || answer.length === 0 || !answer.every(offered)) {
        return "Choose at least one of the options.";
      }
      if (tooLong) return TOO_LONG;
      return new Set(answer).size === answer.length ? null : "Choose each option once.";
    case "checkbox":
      return typeof answer === "boolean" ? null : "Tick or clear the box.";
    case "numeric":
      return isNumber(answer) ? outside(answer, question.range) : "Enter a number.";
    case "measurement": {
      const { value, unit } = (answer ?? {}) as { value?: unknown; unit?: unknown };
      return isNumber(value) && typeof unit === "string" && Object.hasOwn(UNITS, unit)
        ? outside(value, UNITS[unit].range)
        : "Enter a number and choose its unit.";
    }
    default:
      return isText(answer)
        ? null
        : typeof answer === "string" && answer.length > MAX_TEXT
          ? TOO_LONG
          : "Enter an answer.";
  }
}

/** How an answer is kept: words exactly as typed, anything else as JSON. */
export function storeAnswer(answer: unknown): string {
  return typeof answer === "string" ? answer : JSON.stringify(answer);
}

/**
 * An answer as it was given. Only the kinds of question whose answers are kept
 * as JSON are read as JSON, so typed words that look like it stay as typed.
 */
export function readAnswer(stored: string | null, type: string): unknown {
  if (stored === null) return null;
  if (!["numeric", "multiselect", "measurement", "checkbox", "yes_no"].includes(type.toLowerCase())) {
    return stored;
  }
  try {
    return JSON.parse(stored);
  } catch {
    return stored;
  }
}

/** Whether something was answered at all. Older interviews can hold blanks. */
export function isAnswered(answer: unknown): boolean {
  if (answer === undefined || answer === null) return false;
  if (typeof answer === "string") return answer.trim() !== "";
  return !Array.isArray(answer) || answer.length > 0;
}

/** Whether there is nothing on a card: no answer, or a unit with no number. */
export function isBlank(answer: unknown): boolean {
  if (answer && typeof answer === "object" && !Array.isArray(answer)) {
    return !isAnswered((answer as { value?: unknown }).value);
  }
  return !isAnswered(answer);
}

/** An answer in the words the person saw when they chose it. */
export function answerText(questionId: string, answer: unknown): string {
  if (!isAnswered(answer)) return "No answer provided";
  const question = INTERVIEW_QUESTION_LIBRARY.find((q) => q.id === questionId);
  const label = (value: unknown): string => {
    const option = question?.options?.find((o) => o.value === value);
    if (option) return option.label;
    if (question?.type === "yes_no" && typeof value === "string") {
      return value.charAt(0).toUpperCase() + value.slice(1);
    }
    return String(value);
  };
  if (typeof answer === "boolean") return answer ? "Yes" : "No";
  if (Array.isArray(answer)) return answer.map(label).join(", ");
  if (typeof answer === "object") {
    const { value, unit } = answer as { value?: unknown; unit?: string };
    return value === undefined
      ? JSON.stringify(answer)
      : `${value} ${UNITS[unit ?? ""]?.sign ?? unit ?? ""}`.trim();
  }
  return label(answer);
}
