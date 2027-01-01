// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState, type ComponentProps } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Coming back to an interview asks what someone who never left would be asked.

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
type Accept = (s: { id: string; question: string; answer: string }) => Promise<void>;
let accept: Accept;
let remaining: { questionText: string }[];
vi.mock("../AISuggestedQuestion", async (original) => ({
  ...(await original<object>()),
  AISuggestedQuestion: (props: { onAccept: Accept; remainingQuestions: typeof remaining }) => {
    accept = props.onAccept;
    remaining = props.remainingQuestions;
    return null;
  },
}));
vi.mock("../QuestionCard", () => ({
  QuestionCard: function Card({ question, initial, onAnswer }: {
    question: { text: string };
    initial?: { answer: unknown };
    onAnswer: (a: string) => Promise<void>;
  }) {
    // Like the card itself, it shows what it was opened with.
    const [opened] = useState(initial?.answer);
    return (
      <>
        <button type="button" onClick={() => void onAnswer("yes").catch(() => {})}>{question.text}</button>
        <output data-testid="card">{String(opened)}</output>
      </>
    );
  },
}));

import { isQuestionShown } from "@/lib/interview/conditions";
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
let status: string;
const corrected = new Set<string>();
let times: { startedAt?: string; completedAt?: string };
/** The interview as the server has it now. Every reply carries it. */
const session = () => ({
  id: "s1", userId: "u1", formTemplateId: "t1", status, ...times,
  responses: answers(saved), ruledOut: answers(ruledOut),
});
/** Stands in for the server when a test needs another reply. */
let reply: (url: string, init?: RequestInit) => Response | undefined;
const sentTo = (path: string) =>
  vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith(path));

beforeEach(() => {
  saved = {};
  ruledOut = {};
  status = "IN_PROGRESS";
  times = {};
  corrected.clear();
  reply = () => undefined;
  window.sessionStorage.clear();
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const other = reply(String(input), init);
    if (other) return other;
    if (String(input).endsWith("/answer")) {
      const { questionId, answer } = JSON.parse(String(init?.body));
      saved = { ...saved, [questionId]: answer };
      corrected.add(questionId);
      const shown = Object.values(tieredQuestions).flat().filter(
        (q) => isQuestionShown(q as never, (field) => saved[field]),
      );
      const totalAnswered = shown.filter((q) => q.id in saved).length;
      status = totalAnswered < shown.length ? "IN_PROGRESS" : "COMPLETED";
      return Response.json({
        totalAnswered, totalQuestions: shown.length,
        progressPercentage: Math.round((totalAnswered / shown.length) * 100), revision: "new",
        sessionStatus: status, session: session(),
      });
    }
    const body = String(input).startsWith("/api/interviews/")
      ? { session: session() }
      : { sessionId: "s1", session: session(), questions: tieredQuestions.tier1, tieredQuestions, totalQuestions: 5, estimatedDuration: 5, standardsCovered: [] };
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
    questionId, questionText: `Ask ${questionId}`, answer, revision: corrected.has(questionId) ? "new" : `was-${questionId}`,
  }));
/** As it is once this page's follow-up is saved with it. */
const withFollowUp = () => ({
  ...session(),
  responses: [
    ...answers(saved),
    { questionId: "ai-suggestion-one", questionText: "AI follow-up: Why?", answer: "Rain", revision: "new" },
  ],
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
  await screen.findByRole("button", { name: "Ask structure" });
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  fireEvent.click(await screen.findByRole("button", { name: "Ask source" }));
  expect(await screen.findByRole("button", { name: "Ask structure" })).toBeInTheDocument();
  expect(JSON.parse(String(sentTo("/answer")[0][1]?.body)).replaces).toBe("was-source");
  expect(screen.getByText(/2 of 5 questions answered/)).toBeInTheDocument();
  // A new one counts once more.
  fireEvent.click(screen.getByRole("button", { name: "Ask structure" }));
  expect(await screen.findByText(/3 of 5 questions answered/)).toBeInTheDocument();
});

it("keeps an accepted follow-up when the interview is opened again", async () => {
  saved = { area: "small", source: "clean", mould: "no", access: "yes", "ai-suggestion-1": "Yes" };
  status = "COMPLETED";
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

it("goes back to correct a saved answer, saying which one, then on to the next left open", async () => {
  saved = { area: "large", source: "clean", structure: "no", mould: "no" };
  resume();
  await screen.findByRole("button", { name: "Ask access" });
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  fireEvent.click(await screen.findByRole("button", { name: "Ask structure" }));
  // Not the one after it, which has been answered.
  expect(await screen.findByRole("button", { name: "Ask access" })).toBeInTheDocument();
  expect(sentTo("/answer").map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
    expect.objectContaining({ questionId: "structure", answer: "yes", replaces: "was-structure" }),
  ]);
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  fireEvent.click(await screen.findByRole("button", { name: "Ask structure" }));
  await waitFor(() => expect(sentTo("/answer")).toHaveLength(2));
  expect(JSON.parse(String(sentTo("/answer")[1][1]?.body)).replaces).toBe("new");
});

it("says an interview is not there, and starts another only when asked to", async () => {
  reply = (url) => (url === "/api/interviews/s1" ? new Response("{}", { status: 404 }) : undefined);
  resume();
  expect(await screen.findByText(/could not be found/)).toBeInTheDocument();
  expect(sentTo("/start")).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "Start a new interview" }));
  expect(await screen.findByRole("button", { name: "Ask area" })).toBeInTheDocument();
  expect(JSON.parse(String(sentTo("/start")[0][1]?.body))).not.toHaveProperty("resumeSessionId");
});

it("carries on when another page has brought in a question, and is not called complete", async () => {
  saved = { area: "small", source: "clean", mould: "no" };
  resume();
  const last = await screen.findByRole("button", { name: "Ask access" });
  saved = { ...saved, area: "large" };
  fireEvent.click(last);
  expect(await screen.findByRole("button", { name: "Ask structure" })).toBeInTheDocument();
  expect(screen.queryByText("Interview Complete")).not.toBeInTheDocument();
});

it("is complete when another page has answered the rest", async () => {
  saved = { area: "small", source: "clean" };
  resume();
  const next = await screen.findByRole("button", { name: "Ask mould" });
  saved = { ...saved, access: "yes" };
  fireEvent.click(next);
  expect(await screen.findByText("Interview Complete")).toBeInTheDocument();
});

it.each(["", "{}", '{"success":true}'])("does not go on when the server only says %j", async (body) => {
  saved = { area: "small", source: "clean" };
  reply = (url) => (url.endsWith("/answer") ? new Response(body, { status: 200 }) : undefined);
  resume();
  fireEvent.click(await screen.findByRole("button", { name: "Ask mould" }));
  await waitFor(() => expect(sentTo("/answer")).toHaveLength(1));
  await act(async () => {});
  expect(screen.getByRole("button", { name: "Ask mould" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Ask access" })).not.toBeInTheDocument();
});

it("has nothing to save when it has only been opened", async () => {
  saved = { area: "small", source: "clean" };
  const changed = vi.fn();
  render(<GuidedInterviewPanel formTemplateId="t1" sessionId="s1" onAnswersChange={changed} />);
  const next = await screen.findByRole("button", { name: "Ask mould" });
  expect(changed).not.toHaveBeenCalled();
  fireEvent.click(next);
  await waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
  expect(changed.mock.calls[0][0].answers).toHaveLength(3);
});

it.each([
  ["2026-12-01T09:00:00Z", "2026-12-01T09:12:00Z", "12 min"],
  ["2026-12-01T09:00:00Z", "2026-12-01T10:05:00Z", "1 h 5 min"],
])("says how long it took from when it was started to when it was finished", async (startedAt, completedAt, took) => {
  saved = { area: "small", source: "clean", mould: "no", access: "yes" };
  status = "COMPLETED";
  times = { startedAt, completedAt };
  resume();
  expect(await screen.findByText(took)).toBeInTheDocument();
});

it("starts one interview when storage is switched off too", async () => {
  const off = () => {
    throw new Error("off");
  };
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(off);
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(off);
  vi.spyOn(Storage.prototype, "removeItem").mockImplementation(off);
  let lost = true;
  // Each key starts one interview. The first was saved, and its reply was lost.
  const started = new Set<string | null>();
  reply = (url, init) => {
    if (!url.endsWith("/start")) return undefined;
    started.add(new Headers(init?.headers).get("Idempotency-Key"));
    return lost ? new Response("", { status: 502 }) : undefined;
  };
  render(<GuidedInterviewPanel formTemplateId="t1" />);
  const again = await screen.findByRole("button", { name: "Retry" });
  lost = false;
  fireEvent.click(again);
  await screen.findByRole("button", { name: "Ask area" });
  const keys = sentTo("/start").map(([, init]) => new Headers(init?.headers).get("Idempotency-Key"));
  expect(keys).toHaveLength(2);
  expect(keys[0]).toMatch(/^[\w-]{20,}$/);
  expect(started.size).toBe(1);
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
    await expect(accept(suggestion)).rejects.toThrow("could not tell whether your answer was saved");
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
      : Response.json({ error: { message: "no" }, current: { answer: "Sound", revision: "theirs" }, session: session() }, { status: 409 });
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

it.each([401, 429, 503])("keeps to the first attempt when trying again is answered with %s", async (code) => {
  const answersTo = [new Response('{"sess', { status: 200 }), new Response("{}", { status: code })];
  reply = (url) => (url.endsWith("/start") ? answersTo.shift() : undefined);
  render(<GuidedInterviewPanel formTemplateId="t1" />);
  fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
  await waitFor(() => expect(sentTo("/start")).toHaveLength(2));
  fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
  await screen.findByRole("button", { name: "Ask area" });
  const keys = sentTo("/start").map(([, init]) => new Headers(init?.headers).get("Idempotency-Key"));
  expect(keys).toHaveLength(3);
  expect(new Set(keys).size).toBe(1);
});

it("counts the time from when it was started, not from when the page heard of it", async () => {
  saved = { area: "small", source: "clean", mould: "no" };
  times = { startedAt: new Date(Date.now() - 12 * 60_000).toISOString() };
  render(<GuidedInterviewPanel formTemplateId="t1" />);
  fireEvent.click(await screen.findByRole("button", { name: "Ask access" }));
  expect(await screen.findByText("12 min")).toBeInTheDocument();
});

it("goes by what was saved when it was opened, not by an earlier look at it", async () => {
  saved = { area: "small", source: "clean", mould: "no", access: "yes" };
  reply = (url) => {
    if (url !== "/api/interviews/s1") return undefined;
    const before = Response.json({ session: { ...session(), status: "COMPLETED" } });
    saved = { ...saved, area: "large" };
    return before;
  };
  resume();
  expect(await screen.findByRole("button", { name: "Ask structure" })).toBeInTheDocument();
  expect(screen.queryByText("Interview Complete")).not.toBeInTheDocument();
});

it("does not call an interview complete until it is saved as finished", async () => {
  saved = { area: "small", source: "clean", mould: "no", access: "yes" };
  const onComplete = vi.fn();
  resume(onComplete);
  expect(await screen.findByText("All questions answered")).toBeInTheDocument();
  expect(screen.queryByText("Interview Complete")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Finish and view full summary" }));
  expect(onComplete).toHaveBeenCalledWith(expect.any(Array), "s1");
});

it("suggests a follow-up from the questions still to be asked, and no others", async () => {
  saved = { area: "small", source: "clean", mould: "no" };
  resume();
  await screen.findByRole("button", { name: "Ask access" });
  reply = (url) =>
    url.endsWith("/answer")
      ? Response.json({
          totalAnswered: 3, totalQuestions: 4, progressPercentage: 75, revision: "new", session: withFollowUp(),
        })
      : undefined;
  await act(() => accept({ id: "one", question: "Why?", answer: "Rain" }));
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  await waitFor(() => expect(remaining).toEqual([{ questionText: "Ask access" }]));
});

it("offers no button that does nothing", async () => {
  resume();
  await screen.findByRole("button", { name: "Ask area" });
  expect(screen.queryByRole("button", { name: /Next/ })).not.toBeInTheDocument();
});

it("says which interview is open, and its report", async () => {
  const onOpened = vi.fn();
  render(<GuidedInterviewPanel formTemplateId="t1" reportId="from-link" onOpened={onOpened} />);
  await screen.findByRole("button", { name: "Ask area" });
  expect(onOpened).toHaveBeenCalledWith({ sessionId: "s1", reportId: null, userId: "u1" });
});

it("changes nothing on the page once it has been left", async () => {
  const before = window.location.href;
  const onOpened = vi.fn();
  let arrive = (_: Response) => {};
  const late = new Promise<Response>((resolve) => { arrive = resolve; });
  const answered = vi.mocked(fetch).getMockImplementation()!;
  vi.mocked(fetch).mockImplementation(async (url, init) =>
    String(url).endsWith("/start") ? late : answered(url, init));
  const view = render(<GuidedInterviewPanel formTemplateId="t1" onOpened={onOpened} />);
  await waitFor(() => expect(sentTo("/start")).toHaveLength(1));
  view.unmount();
  expect(sentTo("/start")[0][1]?.signal?.aborted).toBe(true);
  await act(async () =>
    arrive(Response.json({ sessionId: "s1", session: session(), tieredQuestions })));
  expect(onOpened).not.toHaveBeenCalled();
  expect(window.location.href).toBe(before);
  // Trying again opens the one that was started.
  vi.mocked(fetch).mockImplementation(answered);
  render(<GuidedInterviewPanel formTemplateId="t1" onOpened={onOpened} />);
  await screen.findByRole("button", { name: "Ask area" });
  const keys = sentTo("/start").map(([, init]) => new Headers(init?.headers).get("Idempotency-Key"));
  expect(keys[1]).toBe(keys[0]);
  window.history.replaceState({}, "", before);
});

it("offers to try again when an interview takes too long to be read", async () => {
  vi.useFakeTimers();
  try {
    vi.mocked(fetch).mockImplementation((_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("late", "AbortError")));
      }));
    resume();
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(screen.getByText(/timed out/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  } finally {
    vi.useRealTimers();
  }
});

it("goes by the interview's own details when it is opened again, and says why it can't be", async () => {
  reply = (url) =>
    url.endsWith("/start")
      ? Response.json({ error: { message: "This interview was started from a different form." } }, { status: 400 })
      : undefined;
  render(<GuidedInterviewPanel formTemplateId="t1" sessionId="s1" jobType="FIRE" postcode="123" />);
  expect(await screen.findByText(/started from a different form/)).toBeInTheDocument();
  expect(screen.queryByText(/Check your connection/)).not.toBeInTheDocument();
  expect(JSON.parse(String(sentTo("/start")[0][1]?.body))).toEqual({ formTemplateId: "t1", resumeSessionId: "s1" });
});

it("does not go to a question the answers rule out from the parts of the interview", async () => {
  saved = { area: "small", source: "clean", mould: "no" };
  resume();
  await screen.findByRole("button", { name: "Ask access" });
  // The first of part 2 is not asked, so this is the one after it.
  fireEvent.click(screen.getByRole("button", { name: "2" }));
  expect(await screen.findByRole("button", { name: "Ask mould" })).toBeInTheDocument();
});

it("shows the server's own count when it is opened again, and not one of the page's", async () => {
  saved = { area: "large", source: "clean" };
  reply = (url) =>
    url.endsWith("/start")
      ? Response.json({
          session: { ...session(), progress: { answered: 7, total: 28, percentage: 25 } },
          tieredQuestions, estimatedDuration: 5, standardsCovered: [],
        })
      : undefined;
  resume();
  expect(await screen.findByText(/7 of 28 questions answered/)).toBeInTheDocument();
  expect(screen.getAllByText("25%").length).toBeGreaterThan(0);
  expect(screen.queryByText(/2 of 5 questions/)).not.toBeInTheDocument();
});

it.each(["saved", "refused"])("moves off a question another page has ruled out when a follow-up is %s", async (how) => {
  saved = { area: "large", source: "clean", access: "yes" };
  resume();
  await screen.findByRole("button", { name: "Ask structure" });
  // Another page makes the area small, so the question on this page no longer applies.
  saved = { ...saved, area: "small" };
  reply = (url) =>
    !url.endsWith("/answer")
      ? undefined
      : how === "saved"
        ? Response.json({ totalAnswered: 3, totalQuestions: 4, progressPercentage: 75, revision: "new", session: withFollowUp() })
        : Response.json({ error: {}, current: { answer: "Sun", revision: "theirs" }, session: session() }, { status: 409 });
  await act(async () => {
    await accept({ id: "one", question: "Why?", answer: "Rain" }).catch(() => {});
  });
  expect(screen.getByRole("button", { name: "Ask mould" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Ask structure" })).not.toBeInTheDocument();
});

/** A business's own question, as the server sends it. */
const own = question("gate", 1000);
const savedFollowUp = () => (url: string) =>
  url.endsWith("/answer")
    ? Response.json({
        totalAnswered: 3, totalQuestions: 4, progressPercentage: 75, revision: "new",
        session: withFollowUp(),
      })
    : undefined;

it("asks a question that is brought back while the page is open", async () => {
  saved = { area: "small", source: "clean", mould: "no" };
  resume();
  await screen.findByRole("button", { name: "Ask access" });
  const asks = ["area", "source", "structure", "mould", "access", "gate"];
  reply = (url, init) => {
    if (!url.endsWith("/answer")) return undefined;
    const { questionId, answer } = JSON.parse(String(init?.body));
    saved = { ...saved, [questionId]: answer };
    corrected.add(questionId);
    return Response.json({
      totalAnswered: 4, totalQuestions: 5, progressPercentage: 80, revision: "new",
      session: { ...session(), asks, own: [own] },
    });
  };
  fireEvent.click(screen.getByRole("button", { name: "Ask access" }));
  expect(await screen.findByRole("button", { name: "Ask gate" })).toBeInTheDocument();
  expect(screen.queryByText("All questions answered")).not.toBeInTheDocument();
});

it("draws a card again when its saved answer was changed elsewhere", async () => {
  saved = { area: "small", source: "clean", mould: "no" };
  resume();
  await screen.findByRole("button", { name: "Ask access" });
  fireEvent.click(screen.getByRole("button", { name: "Back" }));
  const shown = await screen.findByTestId("card");
  expect(shown).toHaveTextContent("no");
  saved = { ...saved, mould: "yes, in the hall" };
  corrected.add("mould");
  reply = savedFollowUp();
  await act(() => accept({ id: "one", question: "Why?", answer: "Rain" }));
  expect(screen.getByTestId("card")).toHaveTextContent("yes, in the hall");
});

it("shows an answer with the words it was given to", async () => {
  saved = { area: "small", source: "clean", mould: "no", access: "yes" };
  const then = (given: ReturnType<typeof answers>) =>
    given.map((a) => (a.questionId === "access" ? { ...a, questionText: "How do we get in?" } : a));
  reply = (url) =>
    url.endsWith("/start")
      ? Response.json({
          session: { ...session(), responses: then(answers(saved)) }, tieredQuestions, estimatedDuration: 5,
        })
      : undefined;
  const onComplete = vi.fn();
  resume(onComplete);
  expect(await screen.findByText("How do we get in?")).toBeInTheDocument();
  expect(screen.queryByText("Ask access")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: /full summary/ }));
  expect(onComplete.mock.calls[0][0]).toContainEqual({
    questionId: "access", questionText: "How do we get in?", answer: "yes",
  });
});

it("starts another interview after a sign-out in any tab, and the same one until then", async () => {
  const keys = () => sentTo("/start").map(([, init]) => new Headers(init?.headers).get("Idempotency-Key"));
  reply = (url) => (url.endsWith("/start") ? new Response("", { status: 502 }) : undefined);
  render(<GuidedInterviewPanel formTemplateId="t1" />);
  fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
  await waitFor(() => expect(keys()).toHaveLength(2));
  // In another tab, which can't reach what this one keeps.
  await screen.findByRole("button", { name: "Retry" });
  window.localStorage.setItem("ra-interview-signed-out", "another");
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(keys()).toHaveLength(3));
  window.localStorage.clear();
  expect(keys()[1]).toBe(keys()[0]);
  expect(keys()[2]).not.toBe(keys()[0]);
});
