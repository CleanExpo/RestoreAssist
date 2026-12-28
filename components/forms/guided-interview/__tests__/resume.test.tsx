// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Coming back to an interview asks what someone who never left would be asked.

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
type Accept = (s: { id: string; question: string; answer: string }) => Promise<void>;
let accept: Accept;
vi.mock("../AISuggestedQuestion", () => ({
  AISuggestedQuestion: ({ onAccept }: { onAccept: Accept }) => {
    accept = onAccept;
    return null;
  },
}));
vi.mock("../QuestionCard", () => ({
  QuestionCard: ({ question, onAnswer }: { question: { text: string }; onAnswer: (a: string) => Promise<void> }) => (
    <button type="button" onClick={() => void onAnswer("yes").catch(() => {})}>{question.text}</button>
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
let saved: Record<string, unknown>;
let ruledOut: Record<string, unknown>;
/** Stands in for the server when a test needs another reply. */
let reply: (url: string, init?: RequestInit) => Response | undefined;
const sentTo = (path: string) =>
  vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith(path));

beforeEach(() => {
  ruledOut = {};
  reply = () => undefined;
  window.sessionStorage.clear();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const other = reply(String(input), init);
    if (other) return other;
    if (String(input).endsWith("/answer")) {
      return new Response(JSON.stringify({ totalAnswered: 2, totalQuestions: 4, progressPercentage: 50, revision: "new" }));
    }
    const body = String(input).startsWith("/api/interviews/")
      ? {
          session: {
            id: "s1",
            formTemplateId: "t1",
            responses: answers(saved),
            ruledOut: answers(ruledOut),
          },
        }
      : { sessionId: "s1", questions: tieredQuestions.tier1, tieredQuestions, totalQuestions: 5, estimatedDuration: 5, standardsCovered: [] };
    return new Response(JSON.stringify(body));
  }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const answers = (given: Record<string, unknown>) =>
  Object.entries(given).map(([questionId, answer]) => ({
    questionId, questionText: `Ask ${questionId}`, answer, revision: `was-${questionId}`,
  }));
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

it("tries the same interview again when it could not be opened, and never starts another", async () => {
  saved = { area: "large", source: "clean" };
  let failing = true;
  reply = (url) =>
    failing && url === "/api/interviews/s1" ? new Response("{}", { status: 503 }) : undefined;
  resume();
  expect(await screen.findByText(/could not be opened. Your saved answers are safe/)).toBeInTheDocument();
  expect(sentTo("/start")).toHaveLength(0);
  failing = false;
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByRole("button", { name: "Ask structure" })).toBeInTheDocument();
  expect(sentTo("/start").map(([, init]) => JSON.parse(String(init?.body)).resumeSessionId)).toEqual(["s1"]);
});

it("starts one interview however often the reply is lost, and a new one after that", async () => {
  let lost = 2;
  reply = (url) => {
    if (!url.endsWith("/start") || lost-- <= 0) return undefined;
    // Saved, then the reply is cut short.
    return new Response('{"sess', { status: 200 });
  };
  const view = render(<GuidedInterviewPanel formTemplateId="t1" />);
  fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
  await waitFor(() => expect(sentTo("/start")).toHaveLength(2));
  view.unmount(); // and the page is reloaded
  render(<GuidedInterviewPanel formTemplateId="t1" />);
  expect(await screen.findByRole("button", { name: "Ask area" })).toBeInTheDocument();
  cleanup();
  render(<GuidedInterviewPanel formTemplateId="t1" />);
  await screen.findByRole("button", { name: "Ask area" });
  const keys = sentTo("/start").map(([, init]) => new Headers(init?.headers).get("Idempotency-Key"));
  expect(keys).toHaveLength(4);
  expect(new Set(keys.slice(0, 3)).size).toBe(1);
  expect(keys[0]).toBeTruthy();
  expect(keys[3]).not.toBe(keys[0]);
});

it("says which answer a correction replaces, and leaves out one that no longer applies", async () => {
  saved = { area: "small", source: "clean", mould: "no" };
  ruledOut = { structure: "cracked" };
  const onComplete = vi.fn();
  resume(onComplete);
  fireEvent.click(await screen.findByRole("button", { name: "Ask access" }));
  fireEvent.click(await screen.findByRole("button", { name: "View full summary" }));
  const [qa, sessionId] = onComplete.mock.calls[0];
  expect(sessionId).toBe("s1");
  expect(qa.map((a: { questionId: string }) => a.questionId)).toEqual(["area", "source", "mould", "access"]);
  expect(JSON.parse(String(sentTo("/answer")[0][1]?.body))).toMatchObject({ questionId: "access", replaces: null });
});

it("keeps one follow-up, whose id stays the same, when saving it is tried again", async () => {
  saved = { area: "large", source: "clean", structure: "no", mould: "no" };
  let lost = true;
  reply = (url) => (lost && url.endsWith("/answer") ? new Response("", { status: 200 }) : undefined);
  const onComplete = vi.fn();
  resume(onComplete);
  await screen.findByRole("button", { name: "Ask access" });
  const suggestion = { id: "one", question: "Why?", answer: "Rain" };
  await act(async () => {
    await expect(accept(suggestion)).rejects.toThrow("was not saved");
  });
  lost = false;
  await act(() => accept(suggestion));
  await act(() => accept(suggestion));
  expect(new Set(sentTo("/answer").map(([, init]) => JSON.parse(String(init?.body)).questionId))).toEqual(
    new Set(["ai-suggestion-one"]),
  );
  fireEvent.click(screen.getByRole("button", { name: "Ask access" }));
  fireEvent.click(await screen.findByRole("button", { name: "View full summary" }));
  expect(onComplete.mock.calls[0][0].filter((a: { answer: string }) => a.answer === "Rain")).toHaveLength(1);
});

it("shows both answers when somebody else gave another one, and replaces it when asked again", async () => {
  saved = { area: "large", source: "clean", mould: "no" };
  const bodies: { replaces: string | null }[] = [];
  reply = (url, init) => {
    if (!url.endsWith("/answer")) return undefined;
    bodies.push(JSON.parse(String(init?.body)));
    return bodies.length > 1
      ? undefined
      : Response.json({ error: { message: "no" }, current: { answer: "Sound", revision: "theirs" } }, { status: 409 });
  };
  resume();
  await screen.findByRole("button", { name: "Ask structure" });
  let refused: unknown;
  await act(async () => {
    refused = await accept({ id: "one", question: "Why?", answer: "Rain" }).catch((e: Error) => e.message);
  });
  expect(refused).toMatch(/already answered: Sound\. Yours is not saved/);
  await act(() => accept({ id: "one", question: "Why?", answer: "Rain" }));
  expect(bodies.map((b) => b.replaces)).toEqual([null, "theirs"]);
});
