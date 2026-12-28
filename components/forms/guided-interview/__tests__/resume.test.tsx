// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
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
    const body = String(input).startsWith("/api/interviews/")
      ? {
          session: {
            id: "s1",
            formTemplateId: "t1",
            responses: Object.entries(saved).map(([questionId, answer]) => ({
              questionId, answerValue: JSON.stringify(answer),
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

const resume = () => render(<GuidedInterviewPanel formTemplateId="t1" sessionId="s1" />);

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
