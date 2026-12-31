// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState, type ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Question } from "@/lib/interview";
import {
  AISuggestedQuestion,
  type AISuggestedQuestionProps,
  type FollowUp,
} from "../AISuggestedQuestion";
import { GuidedInterviewPanel } from "../GuidedInterviewPanel";
import { QuestionCard } from "../QuestionCard";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

// What somebody typed stays on the page until it has been saved.

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const question = (over: Partial<Question> = {}): Question => ({
  id: "q", sequenceNumber: 1, text: "What happened?", type: "text",
  standardsReference: [], standardsJustification: "", fieldMappings: [], ...over,
});
const go = () => fireEvent.click(screen.getByRole("button", { name: "Continue" }));

it("keeps an answer that was refused, says why, and saves it on the next try", async () => {
  const onAnswer = vi.fn().mockRejectedValueOnce(new Error("Not saved: try again.")).mockResolvedValue(undefined);
  render(<QuestionCard question={question()} onAnswer={onAnswer} />);
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "A burst pipe" } });
  go();
  expect(await screen.findByRole("alert")).toHaveTextContent("Not saved: try again.");
  expect(screen.getByRole("textbox")).toHaveValue("A burst pipe");
  go();
  await waitFor(() => expect(onAnswer).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
});

it("does not send an empty choice, a blank or half a measurement", async () => {
  const onAnswer = vi.fn();
  const view = render(
    <QuestionCard
      question={question({ type: "multiselect", options: [{ label: "Carpet", value: "carpet" }] })}
      onAnswer={onAnswer}
    />,
  );
  const box = screen.getByRole("checkbox");
  fireEvent.click(box);
  fireEvent.click(box);
  go();
  expect(await screen.findByRole("alert")).toHaveTextContent("Choose at least one of the options.");
  view.unmount();
  render(<QuestionCard question={question({ type: "measurement" })} onAnswer={onAnswer} />);
  fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "20" } });
  go();
  expect(await screen.findByRole("alert")).toHaveTextContent("choose its unit");
  expect(onAnswer).not.toHaveBeenCalled();
});

it("shows and sends a zero", async () => {
  const onAnswer = vi.fn();
  render(<QuestionCard question={question({ type: "numeric" })} onAnswer={onAnswer} />);
  fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "0" } });
  expect(screen.getByRole("spinbutton")).toHaveValue(0);
  go();
  await waitFor(() => expect(onAnswer).toHaveBeenCalledWith(0));
});

it("keeps a typed follow-up through a failed save and a new suggestion, under one id", async () => {
  let asked = 0;
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ question: `Follow-up ${++asked}`, reasoning: "" })));
  let finish: { resolve: () => void; reject: (e: Error) => void };
  const onAccept = vi.fn<AISuggestedQuestionProps["onAccept"]>(
    () => new Promise((resolve, reject) => { finish = { resolve, reject }; }),
  );
  const answered = (n: number) =>
    Array.from({ length: n }, (_, i) => ({ questionText: `Q${i}`, answer: "yes" }));
  const Suggested = (props: Omit<AISuggestedQuestionProps, "followUp" | "onFollowUp">) => {
    const [followUp, setFollowUp] = useState<FollowUp | null>(null);
    return <AISuggestedQuestion {...props} followUp={followUp} onFollowUp={setFollowUp} />;
  };
  const panel = (n: number) => (
    <Suggested sessionId="s" answeredQuestions={answered(n)} remainingQuestions={[]} onAccept={onAccept} />
  );
  const view = render(panel(3));
  fireEvent.click(await screen.findByRole("button", { name: "Answer this" }));
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "It rained" } });
  fireEvent.click(screen.getByRole("button", { name: "Save answer" }));
  // Nothing can be typed that the save would then throw away.
  await waitFor(() => expect(screen.getByRole("textbox")).toHaveAttribute("readonly"));
  view.rerender(panel(4));
  await act(async () => finish.reject(new Error("Not saved")));
  expect(screen.getByRole("alert")).toHaveTextContent("Not saved");
  expect(screen.getByText("Follow-up 1")).toBeInTheDocument();
  expect(screen.getByRole("textbox")).toHaveValue("It rained");

  fireEvent.click(screen.getByRole("button", { name: "Save answer" }));
  await act(async () => finish.resolve());
  expect(onAccept.mock.calls[0][0]).toEqual(onAccept.mock.calls[1][0]);
  expect(onAccept.mock.calls[0][0].id).toBeTruthy();
  // Only now does the next one take its place, with an empty box.
  expect(await screen.findByText("Follow-up 2")).toBeInTheDocument();
  expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
});

it("does not show another choice as made while one is being saved", async () => {
  let done = () => {};
  const onAnswer = vi.fn(() => new Promise<void>((resolve) => { done = resolve; }));
  const options = [{ label: "Clean", value: "clean" }, { label: "Grey", value: "grey" }];
  render(<QuestionCard question={question({ type: "multiple_choice", options })} onAnswer={onAnswer} />);
  fireEvent.click(screen.getByText("Clean"));
  go();
  await waitFor(() => expect(onAnswer).toHaveBeenCalledWith("clean"));
  fireEvent.click(screen.getByText("Grey").closest("div.group")!);
  expect(screen.getByRole("radio", { name: "Clean" })).toBeChecked();
  expect(screen.getByRole("radio", { name: "Grey" })).not.toBeChecked();
  await act(async () => done());
});

it("promises nothing about the report", () => {
  const fieldMappings = [{ formFieldId: "waterCategory", confidence: 100 }];
  render(<QuestionCard question={question({ fieldMappings })} onAnswer={vi.fn()} />);
  expect(screen.queryByText(/automatically fill|Auto-population/)).not.toBeInTheDocument();
});

describe("in an interview", () => {
  const ask = (id: string, sequenceNumber: number) => question({ id, sequenceNumber, text: `Ask ${id}` });
  const tier1 = ["one", "two", "three"].map((id, i) => ask(id, i + 1));
  const tier2 = [ask("four", 6)];
  let answer: (body: { questionId: string }) => Response | Promise<Response>;
  const saved = (questionId: string) =>
    Response.json({
      totalAnswered: 4, totalQuestions: 4, progressPercentage: 100, revision: `r-${questionId}`,
      sessionStatus: "COMPLETED",
    });
  const open = async (onComplete?: ComponentProps<typeof GuidedInterviewPanel>["onComplete"]) => {
    for (const quiet of ["log", "error"] as const) vi.spyOn(console, quiet).mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/suggest-next")) return Response.json({ question: "Any smell?", reasoning: "" });
      if (url.endsWith("/answer")) return answer(JSON.parse(String(init?.body)));
      if (url.endsWith("/start")) {
        return Response.json({
          sessionId: "s1", questions: tier1, tieredQuestions: { tier1, tier2, tier3: [], tier4: [] },
          estimatedDuration: 5, standardsCovered: [],
        });
      }
      return Response.json({
        session: {
          id: "s1", formTemplateId: "t1", status: "IN_PROGRESS",
          responses: tier1.map((q) => ({ questionId: q.id, questionText: q.text, answer: `was ${q.id}`, revision: "r" })),
        },
      });
    }));
    render(<GuidedInterviewPanel formTemplateId="t1" sessionId="s1" onComplete={onComplete} />);
    await screen.findByText("Ask four");
  };
  const box = () => screen.getByPlaceholderText("Enter your answer...");
  const back = () => fireEvent.click(screen.getByRole("button", { name: "Back" }));

  it("shows a saved answer when its question is opened again", async () => {
    await open();
    back();
    expect(await screen.findByText("Ask three")).toBeInTheDocument();
    expect(box()).toHaveValue("was three");
  });

  it("stays on a question while it saves, and keeps a refused answer when it is left", async () => {
    let refuse = (_: Response) => {};
    answer = () => new Promise<Response>((resolve) => { refuse = resolve; });
    await open();
    fireEvent.change(box(), { target: { value: "Under the sink" } });
    go();
    await waitFor(() => expect(box()).toBeDisabled());
    back();
    fireEvent.click(screen.getByRole("button", { name: "1" }));
    expect(screen.getByText("Ask four")).toBeInTheDocument();
    await act(async () => refuse(Response.json({ error: { message: "Not taken." } }, { status: 422 })));
    expect(await screen.findByText("Not taken.")).toBeInTheDocument();
    back();
    expect(await screen.findByText("Ask three")).toBeInTheDocument();
    // On to the one still open, with what was typed and why it was refused.
    answer = ({ questionId }) =>
      Response.json({
        totalAnswered: 3, totalQuestions: 4, progressPercentage: 75, revision: `r-${questionId}`,
        sessionStatus: "IN_PROGRESS",
      });
    go();
    expect(await screen.findByText("Ask four")).toBeInTheDocument();
    expect(box()).toHaveValue("Under the sink");
    expect(screen.getByText("Not taken.")).toBeInTheDocument();
  });

  it("does not finish over a follow-up that is typed or still saving, and then includes it", async () => {
    const onComplete = vi.fn();
    answer = ({ questionId }) => saved(questionId);
    await open(onComplete);
    fireEvent.click(await screen.findByRole("button", { name: "Answer this" }));
    const typed = () => screen.getByLabelText("Your answer to the AI suggested question");
    fireEvent.change(typed(), { target: { value: "Yes, musty" } });
    fireEvent.change(box(), { target: { value: "Tap" } });
    go();
    expect(await screen.findByText("Interview Complete")).toBeInTheDocument();
    expect(typed()).toHaveValue("Yes, musty");
    const finish = () => screen.getByRole("button", { name: "View full summary" });
    expect(finish()).toBeDisabled();

    let save = (_: Response) => {};
    answer = () => new Promise<Response>((resolve) => { save = resolve; });
    fireEvent.click(screen.getByRole("button", { name: "Save answer" }));
    expect(finish()).toBeDisabled();
    await act(async () => save(saved("ai")));
    await waitFor(() => expect(finish()).toBeEnabled());
    fireEvent.click(finish());
    expect(onComplete.mock.calls[0][0].at(-1)).toMatchObject({
      questionText: "AI follow-up: Any smell?", answer: "Yes, musty",
    });
  });

  it("finishes without a follow-up once it is dismissed", async () => {
    const onComplete = vi.fn();
    answer = ({ questionId }) => saved(questionId);
    await open(onComplete);
    fireEvent.click(await screen.findByRole("button", { name: "Answer this" }));
    fireEvent.change(screen.getByLabelText(/AI suggested question/), { target: { value: "Hm" } });
    fireEvent.change(box(), { target: { value: "Tap" } });
    go();
    await screen.findByText("Interview Complete");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    fireEvent.click(screen.getByRole("button", { name: "View full summary" }));
    expect(onComplete.mock.calls[0][0]).toHaveLength(4);
  });
});
