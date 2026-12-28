// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Coming back to an interview asks what someone who never left would be asked.

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("../AISuggestedQuestion", () => ({ AISuggestedQuestion: () => null }));
vi.mock("../QuestionCard", () => ({
  QuestionCard: ({ question, onAnswer }: { question: { text: string }; onAnswer: (a: string) => void }) => (
    <button type="button" onClick={() => onAnswer("yes")}>{question.text}</button>
  ),
}));

import { GuidedInterviewPanel } from "../GuidedInterviewPanel";

const question = (id: string, sequenceNumber: number, over: object = {}) => ({
  id, sequenceNumber, text: `Ask ${id}`, type: "text", fieldMappings: [], standardsReference: [], ...over,
});
const tieredQuestions = {
  tier1: [question("area", 1), question("source", 2)],
  tier2: [
    question("structure", 6, { conditionalShows: [{ field: "area", operator: "neq", value: "small" }] }),
    question("mould", 7),
  ],
  tier3: [question("access", 9)],
  tier4: [],
};
let saved: Record<string, string>;

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    if (String(input).endsWith("/answer")) {
      return new Response(JSON.stringify({ totalAnswered: 2, totalQuestions: 4, progressPercentage: 50 }));
    }
    const body = String(input).startsWith("/api/interviews/")
      ? {
          session: {
            id: "s1",
            formTemplateId: "t1",
            responses: Object.entries(saved).map(([questionId, answer]) => ({
              questionId, questionText: `Ask ${questionId}`, answerValue: JSON.stringify(answer),
            })),
          },
        }
      : { questions: tieredQuestions.tier1, tieredQuestions, totalQuestions: 5, estimatedDuration: 5, standardsCovered: [] };
    return new Response(JSON.stringify(body));
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const resume = (onComplete?: ComponentProps<typeof GuidedInterviewPanel>["onComplete"]) =>
  render(<GuidedInterviewPanel formTemplateId="t1" sessionId="s1" onComplete={onComplete} />);

it("goes on to the later questions, and does not start over", async () => {
  saved = { area: "large", source: "clean" };
  resume();
  fireEvent.click(await screen.findByRole("button", { name: "Ask structure" }));
  fireEvent.click(await screen.findByRole("button", { name: "Ask mould" }));
  expect(await screen.findByRole("button", { name: "Ask access" })).toBeInTheDocument();
  // The same interview, not a new one.
  const start = vi.mocked(fetch).mock.calls.find(([url]) => String(url).endsWith("/start"));
  expect(JSON.parse(String(start?.[1]?.body))).toMatchObject({ resumeSessionId: "s1" });
});

it("leaves out a question the answers so far rule out", async () => {
  saved = { area: "small", source: "clean" };
  resume();
  expect(await screen.findByRole("button", { name: "Ask mould" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Ask structure" })).not.toBeInTheDocument();
});

it("shows the progress that was saved, so a corrected answer counts once", async () => {
  saved = { area: "large", source: "clean" };
  resume();
  expect(await screen.findByText(/2 of 5 questions answered/)).toBeInTheDocument();
  fireEvent.click(await screen.findByRole("button", { name: "Ask structure" }));
  expect(await screen.findByText(/2 of 4 questions answered/)).toBeInTheDocument();
});

it("keeps an accepted follow-up when the interview is opened again", async () => {
  saved = { area: "small", source: "clean", mould: "no", access: "yes", "ai-suggestion-1": "Yes" };
  const onComplete = vi.fn();
  resume(onComplete);
  fireEvent.click(await screen.findByRole("button", { name: "View full summary" }));
  expect(onComplete.mock.calls[0][0]).toHaveLength(5);
  expect(onComplete.mock.calls[0][0].at(-1)).toMatchObject({ questionId: "ai-suggestion-1" });
});
