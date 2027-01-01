// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState, type ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Question } from "@/lib/interview";
import {
  AISuggestedQuestion,
  type AISuggestedQuestionProps,
  type FollowUp,
} from "../AISuggestedQuestion";
import { GuidedInterviewPanel } from "../GuidedInterviewPanel";
import { ProgressRing } from "../ProgressRing";
import { QuestionCard } from "../QuestionCard";
import { forgetInterviewCopies, keepOnlyInterviewCopiesOf } from "@/lib/interview/device-copies";
import { unsavedAnswers } from "../unsaved-answers";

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

it("takes words for a question that has no choices to offer", async () => {
  const onAnswer = vi.fn();
  const view = render(<QuestionCard question={question({ type: "multiple_choice" })} onAnswer={onAnswer} />);
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Side gate" } });
  go();
  await waitFor(() => expect(onAnswer).toHaveBeenLastCalledWith("Side gate"));
  view.unmount();
  render(<QuestionCard question={question({ type: "multiselect" })} onAnswer={onAnswer} />);
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "Side gate\n\n Garage\nSide gate" } });
  go();
  await waitFor(() => expect(onAnswer).toHaveBeenLastCalledWith(["Side gate", "Garage"]));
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
  type Sent = { questionId: string; answer: unknown; replaces: string | null; moreToSave: boolean };
  let answer: (body: Sent) => Response | Promise<Response>;
  let sent: Sent[];
  let userId: string;
  let given: { questionId: string; questionText: string; answer: unknown; revision: string }[];
  beforeEach(() => {
    window.sessionStorage.clear();
    sent = [];
    userId = "u1";
    answer = ({ questionId }) => saved(questionId);
    given = tier1.map((q) => ({ questionId: q.id, questionText: q.text, answer: `was ${q.id}`, revision: "r" }));
  });
  const session = () => ({
    id: "s1", userId, formTemplateId: "t1", responses: given,
    status: given.some((a) => a.questionId === "four") ? "COMPLETED" : "IN_PROGRESS",
  });
  const saved = (questionId: string) => {
    given = [
      ...given.filter((a) => a.questionId !== questionId),
      {
        questionId, questionText: questionId.startsWith("ai-") ? "AI follow-up: Any smell?" : `Ask ${questionId}`,
        answer: sent.at(-1)?.answer, revision: `r-${questionId}`,
      },
    ];
    const answered = given.filter((a) => !a.questionId.startsWith("ai-")).length;
    return Response.json({
      totalAnswered: answered, totalQuestions: 4, progressPercentage: answered * 25,
      revision: `r-${questionId}`, session: session(),
    });
  };
  const open = async (onComplete?: ComponentProps<typeof GuidedInterviewPanel>["onComplete"]) => {
    for (const quiet of ["log", "error"] as const) vi.spyOn(console, quiet).mockImplementation(() => {});
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/suggest-next")) return Response.json({ question: "Any smell?", reasoning: "" });
      if (url.endsWith("/answer")) {
        sent.push(JSON.parse(String(init?.body)));
        return answer(sent.at(-1)!);
      }
      if (url.endsWith("/start")) {
        return Response.json({
          sessionId: "s1", session: session(), questions: tier1, tieredQuestions: { tier1, tier2, tier3: [], tier4: [] },
          estimatedDuration: 5, standardsCovered: [],
        });
      }
      return Response.json({ session: session() });
    }));
    const view = render(<GuidedInterviewPanel formTemplateId="t1" sessionId="s1" onComplete={onComplete} />);
    await screen.findByText("Ask four");
    return view;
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
    answer = ({ questionId }) => saved(questionId);
    go();
    expect(await screen.findByText("Ask four")).toBeInTheDocument();
    expect(box()).toHaveValue("Under the sink");
    expect(screen.getByText("Not taken.")).toBeInTheDocument();
  });

  it("does not finish over a follow-up that is typed or still saving, and then includes it", async () => {
    const onComplete = vi.fn();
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
    await waitFor(() => expect(sent).toHaveLength(2));
    await act(async () => save(saved(sent.at(-1)!.questionId)));
    await waitFor(() => expect(finish()).toBeEnabled());
    fireEvent.click(finish());
    expect(onComplete.mock.calls[0][0].at(-1)).toMatchObject({
      questionText: "AI follow-up: Any smell?", answer: "Yes, musty",
    });
  });

  it("finishes without a follow-up once it is dismissed", async () => {
    const onComplete = vi.fn();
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

  const followUpBox = () => screen.getByLabelText("Your answer to the AI suggested question");
  const type = (value: string) => fireEvent.change(box(), { target: { value } });
  const refused = () => Response.json({ error: { message: "Not taken." } }, { status: 422 });

  it("comes back to a correction that was not saved before it can be finished", async () => {
    await open();
    back();
    await screen.findByText("Ask three");
    answer = refused;
    type("A new three");
    go();
    expect(await screen.findByText("Not taken.")).toBeInTheDocument();
    answer = ({ questionId }) => saved(questionId);
    back();
    await screen.findByText("Ask two");
    go();
    expect(await screen.findByText("Ask three")).toBeInTheDocument();
    expect(box()).toHaveValue("A new three");
    fireEvent.click(screen.getByRole("button", { name: "1" }));
    await screen.findByText("Ask one");
    go();
    // The correction first, then the one still open.
    await waitFor(() => expect(box()).toHaveValue("A new three"));
    go();
    expect(await screen.findByText("Ask four")).toBeInTheDocument();
    expect(sent.filter((s) => s.questionId === "three").at(-1)?.answer).toBe("A new three");
  });

  it("keeps what was typed when the page is left, for the same person only", async () => {
    const view = await open();
    type("Under the sink");
    fireEvent.click(await screen.findByRole("button", { name: "Answer this" }));
    fireEvent.change(followUpBox(), { target: { value: "Yes, musty" } });
    view.unmount();

    userId = "someone-else";
    const theirs = await open();
    expect(box()).toHaveValue("");
    expect(screen.queryByDisplayValue("Yes, musty")).not.toBeInTheDocument();
    theirs.unmount();

    userId = "u1";
    const again = await open();
    expect(box()).toHaveValue("Under the sink");
    expect(followUpBox()).toHaveValue("Yes, musty");
    fireEvent.click(screen.getByRole("button", { name: "Save answer" }));
    await waitFor(() => expect(screen.queryByDisplayValue("Yes, musty")).not.toBeInTheDocument());
    go();
    expect(await screen.findByText("Interview Complete")).toBeInTheDocument();
    again.unmount();
    // Saved, so there is nothing left to keep.
    expect(window.sessionStorage).toHaveLength(0);
  });

  it("says when more is still to be saved, so that it is not finished early", async () => {
    await open();
    fireEvent.click(await screen.findByRole("button", { name: "Answer this" }));
    fireEvent.change(followUpBox(), { target: { value: "Yes, musty " } });
    type("Tap");
    go();
    await screen.findByText(/Save your follow-up answer/);
    fireEvent.click(screen.getByRole("button", { name: "Save answer" }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent.map((s) => s.moreToSave)).toEqual([true, false]);
    // As it was typed.
    expect(sent[1].answer).toBe("Yes, musty ");
  });

  it("replaces only the answer somebody has seen, when several were changed elsewhere", async () => {
    await open();
    back();
    await screen.findByText("Ask three");
    type("My three");
    fireEvent.click(screen.getByRole("button", { name: "1" }));
    await screen.findByText("Ask one");
    // Meanwhile another page answers both.
    given = given.map((a) => ({ ...a, answer: `their ${a.questionId}`, revision: `theirs-${a.questionId}` }));
    const conflict = ({ questionId }: Sent) =>
      Response.json(
        { error: {}, current: given.find((a) => a.questionId === questionId), session: session() },
        { status: 409 },
      );
    answer = conflict;
    type("My one");
    go();
    expect(await screen.findByText(/already answered: their one/)).toBeInTheDocument();
    answer = ({ questionId }) => saved(questionId);
    go();
    await waitFor(() => expect(box()).toHaveValue("My three"));
    answer = conflict;
    go();
    expect(await screen.findByText(/already answered: their three/)).toBeInTheDocument();
    expect(sent.map((s) => [s.questionId, s.replaces])).toEqual([
      ["one", "r"], ["one", "theirs-one"], ["three", "r"],
    ]);
  });

  const later = () => {
    const replies: ((r: Response) => void)[] = [];
    answer = () => new Promise<Response>((resolve) => replies.push(resolve));
    return replies;
  };

  it("sends one answer at a time, so an older reply never comes last", async () => {
    await open();
    fireEvent.click(await screen.findByRole("button", { name: "Answer this" }));
    fireEvent.change(followUpBox(), { target: { value: "Yes, musty" } });
    const replies = later();
    fireEvent.click(screen.getByRole("button", { name: "Save answer" }));
    type("Tap");
    go();
    await waitFor(() => expect(replies).toHaveLength(1));
    await act(async () => {});
    expect(sent.map((s) => s.questionId)).toEqual([expect.stringMatching(/^ai-/)]);
    await act(async () => replies[0](saved(sent[0].questionId)));
    await waitFor(() => expect(sent).toHaveLength(2));
    await act(async () => replies[1](saved("four")));
    expect(await screen.findByText("Interview Complete")).toBeInTheDocument();
    expect(screen.getByText("of 4")).toBeInTheDocument();
    expect(screen.getByText("Yes, musty")).toBeInTheDocument();
  });

  it("takes nothing typed beside the last answer while that is being saved", async () => {
    await open();
    fireEvent.click(await screen.findByRole("button", { name: "Answer this" }));
    const replies = later();
    type("Tap");
    go();
    await waitFor(() => expect(replies).toHaveLength(1));
    expect(followUpBox()).toHaveAttribute("readonly");
    expect(screen.getByRole("button", { name: "Save answer" })).toBeDisabled();
    await act(async () => replies[0](refused()));
    expect(followUpBox()).not.toHaveAttribute("readonly");
  });

  it("keeps what is typed after coming back, when the answer before it is saved late", async () => {
    const replies = later();
    const first = await open();
    type("The old one");
    go();
    await waitFor(() => expect(replies).toHaveLength(1));
    first.unmount();
    const second = await open();
    type("The new one");
    await act(async () => replies[0](saved("four")));
    second.unmount();
    expect(window.sessionStorage.getItem("ra-interview-unsaved:u1:s1")).toContain("The new one");
  });

  it("forgets an answer that is saved after the page was left", async () => {
    const replies = later();
    const view = await open();
    type("Tap");
    go();
    await waitFor(() => expect(replies).toHaveLength(1));
    view.unmount();
    expect(window.sessionStorage).toHaveLength(1);
    await act(async () => replies[0](saved("four")));
    expect(window.sessionStorage).toHaveLength(0);
  });

  it("keeps an answer to a ruled out question until the interview is saved as finished", async () => {
    tier2[0] = question({
      id: "four", sequenceNumber: 6, text: "Ask four",
      conditionalShows: [{ field: "three", operator: "neq", value: "none" }],
    });
    const view = await open(vi.fn());
    type("Acme");
    back();
    await screen.findByText("Ask three");
    type("none");
    go();
    fireEvent.click(await screen.findByRole("button", { name: /full summary/ }));
    view.unmount();
    const kept = () => window.sessionStorage.getItem("ra-interview-unsaved:u1:s1");
    expect(kept()).toContain("Acme");
    // Another page brought the question back, and answered it.
    const before = unsavedAnswers.edits({ id: "s1", userId: "u1" });
    unsavedAnswers.finished({ id: "s1", userId: "u1", responses: [{ questionId: "four" }] }, before);
    expect(kept()).toContain("Acme");
    // Typed since it was sent to be finished.
    unsavedAnswers.finished({ id: "s1", userId: "u1", responses: [{ questionId: "three" }] }, new Set(["another edit"]));
    expect(kept()).toContain("Acme");
    unsavedAnswers.finished({ id: "s1", userId: "u1", responses: [{ questionId: "three" }] }, before);
    expect(kept()).toBeNull();
    tier2[0] = ask("four", 6);
  });

  it("says when something entered is not saved, and when it is", async () => {
    const told = vi.fn();
    const view = await open();
    view.rerender(<GuidedInterviewPanel formTemplateId="t1" sessionId="s1" onUnsavedChange={told} />);
    expect(told).toHaveBeenLastCalledWith(false, false);
    answer = refused;
    type("Tap");
    expect(told).toHaveBeenLastCalledWith(true, false);
    go();
    expect(await screen.findByText("Not taken.")).toBeInTheDocument();
    expect(told).toHaveBeenLastCalledWith(true, false);
    answer = ({ questionId }) => saved(questionId);
    go();
    await screen.findByText("Interview Complete");
    expect(told).toHaveBeenLastCalledWith(false, false);
  });

  it("replaces another answer to a follow-up only once it has been shown", async () => {
    const view = await open();
    fireEvent.click(await screen.findByRole("button", { name: "Answer this" }));
    fireEvent.change(followUpBox(), { target: { value: "Musty" } });
    view.unmount();
    const { id } = JSON.parse(window.sessionStorage.getItem("ra-interview-unsaved:u1:s1")!).followUp;
    const theirs = {
      questionId: `ai-suggestion-${id}`, questionText: "AI follow-up: Any smell?",
      answer: "Strong chemical smell", revision: "theirs",
    };
    given = [...given, theirs];
    answer = ({ replaces }) =>
      replaces === "theirs"
        ? saved(theirs.questionId)
        : Response.json({ error: {}, current: theirs, session: session() }, { status: 409 });
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Save answer" }));
    expect(await screen.findByText(/already answered: Strong chemical smell/)).toBeInTheDocument();
    expect(followUpBox()).toHaveValue("Musty");
    fireEvent.click(screen.getByRole("button", { name: "Save answer" }));
    await waitFor(() => expect(sent.map((s) => s.replaces)).toEqual([null, "theirs"]));
  });

  it("keeps the same words typed again after the first were sent, and the same follow-up", async () => {
    const replies = later();
    const first = await open();
    type("Tap");
    go();
    await waitFor(() => expect(replies).toHaveLength(1));
    first.unmount();
    const second = await open();
    type("Sink");
    type("Tap");
    await act(async () => replies[0](saved("four")));
    second.unmount();
    expect(window.sessionStorage.getItem("ra-interview-unsaved:u1:s1")).toContain("Tap");
  });

  it("forgets a follow-up that is saved after the page was left, and keeps one changed since", async () => {
    const view = await open();
    fireEvent.click(await screen.findByRole("button", { name: "Answer this" }));
    fireEvent.change(followUpBox(), { target: { value: "Musty" } });
    const replies = later();
    fireEvent.click(screen.getByRole("button", { name: "Save answer" }));
    await waitFor(() => expect(replies).toHaveLength(1));
    view.unmount();
    const second = await open();
    fireEvent.change(followUpBox(), { target: { value: "Damp" } });
    fireEvent.change(followUpBox(), { target: { value: "Musty" } });
    const whose = { id: "s1", userId: "u1" };
    await act(async () => replies[0](saved(sent[0].questionId)));
    expect(unsavedAnswers.read(whose).followUp?.text).toBe("Musty");
    // Sent again and not changed since: now it goes.
    fireEvent.click(screen.getByRole("button", { name: "Save answer" }));
    await waitFor(() => expect(replies).toHaveLength(2));
    second.unmount();
    expect(unsavedAnswers.read(whose).followUp?.text).toBe("Musty");
    await act(async () => replies[1](saved(sent[1].questionId)));
    expect(unsavedAnswers.read(whose).followUp).toBeNull();
  });

  it("says a cleared answer is still saved, asks for it before finishing, and can put it back", async () => {
    const told = vi.fn();
    const view = await open();
    view.rerender(<GuidedInterviewPanel formTemplateId="t1" sessionId="s1" onUnsavedChange={told} />);
    back();
    await screen.findByText("Ask three");
    type("");
    expect(told).toHaveBeenLastCalledWith(true, false);
    expect(screen.getByText(/still saved: was three/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "1" }));
    await screen.findByText("Ask one");
    go();
    // Back to the cleared one first.
    expect(await screen.findByText(/still saved: was three/)).toBeInTheDocument();
    expect(sent[0].moreToSave).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "keep the saved answer" }));
    expect(box()).toHaveValue("was three");
    expect(told).toHaveBeenLastCalledWith(false, false);
  });

  it("does not call the earlier answer saved after a correction went unanswered", async () => {
    const told = vi.fn();
    const view = await open();
    view.rerender(<GuidedInterviewPanel formTemplateId="t1" sessionId="s1" onUnsavedChange={told} />);
    back();
    await screen.findByText("Ask three");
    // Saved, and its reply is lost.
    answer = ({ questionId }) => {
      saved(questionId);
      throw new TypeError("offline");
    };
    type("Replacement");
    go();
    expect(await screen.findByText(/could not tell whether your answer was saved/)).toBeInTheDocument();
    type("");
    expect(screen.queryByText(/still saved/)).not.toBeInTheDocument();
    type("was three");
    expect(told).toHaveBeenLastCalledWith(true, false);
    // It has to be sent, and is told what is there.
    answer = ({ replaces, questionId }) =>
      replaces === "r-three"
        ? saved(questionId)
        : Response.json(
            { error: {}, current: { answer: "Replacement", revision: "r-three" }, session: session() },
            { status: 409 },
          );
    go();
    expect(await screen.findByText(/already answered: Replacement/)).toBeInTheDocument();
    go();
    expect(await screen.findByText("Ask four")).toBeInTheDocument();
    expect(given.find((a) => a.questionId === "three")?.answer).toBe("was three");
  });

  it.each([
    ["no interview in it", () => ({})],
    ["an interview with no answers", () => ({ ...session(), responses: [] })],
    ["an earlier answer in it", () => ({ ...session(), responses: [...given, { questionId: "four", questionText: "", answer: "Old", revision: "r-old" }] })],
  ])("keeps what was typed when a reply has %s", async (_, interview) => {
    await open();
    answer = () =>
      Response.json({
        revision: "r-four", totalAnswered: 1, totalQuestions: 4, progressPercentage: 25, session: interview(),
      });
    type("Tap");
    go();
    expect(await screen.findByText(/could not tell whether your answer was saved/)).toBeInTheDocument();
    expect(box()).toHaveValue("Tap");
    expect(window.sessionStorage.getItem("ra-interview-unsaved:u1:s1")).toContain("Tap");
  });

  it("moves off a question that is refused because it is not asked any more", async () => {
    await open();
    given = given.filter((a) => a.questionId !== "two");
    answer = () =>
      Response.json(
        { error: { message: "No longer part of it." }, session: { ...session(), asks: ["one", "two", "three"] } },
        { status: 422 },
      );
    type("Tap");
    go();
    expect(await screen.findByText("Ask two")).toBeInTheDocument();
    expect(screen.queryByText("Ask four")).not.toBeInTheDocument();
    expect(screen.getByText(/Question 2 of 3/)).toBeInTheDocument();
  });

  it("shows what was entered for a question that is withdrawn, to be copied before finishing", async () => {
    await open();
    answer = () =>
      Response.json(
        { error: { message: "No longer part of it." }, session: { ...session(), asks: ["one", "two", "three"] } },
        { status: 422 },
      );
    type("Under the sink, behind the panel");
    go();
    expect(await screen.findByText("All questions answered")).toBeInTheDocument();
    expect(screen.getByText(/was not saved, because the interview no longer asks for it/)).toBeInTheDocument();
    expect(screen.getByText("Ask four")).toBeInTheDocument();
    expect(screen.getByText("Under the sink, behind the panel")).toBeInTheDocument();
    cleanup();

    // And after it is opened again, when its words are no longer sent.
    const words = tier2.splice(0);
    given = given.filter((a) => a.questionId !== "four");
    vi.mocked(fetch).mockClear();
    render(<GuidedInterviewPanel formTemplateId="t1" sessionId="s1" />);
    expect(await screen.findByText("Under the sink, behind the panel")).toBeInTheDocument();
    expect(screen.getByText("Ask four")).toBeInTheDocument();
    tier2.push(...words);
  });

  it("keeps an answer changed back while the change before it is still on its way", async () => {
    const replies = later();
    const first = await open();
    back();
    await screen.findByText("Ask three");
    type("Replacement");
    go();
    await waitFor(() => expect(replies).toHaveLength(1));
    first.unmount();
    // Opened again before the server has it, and put back to what it was.
    render(<GuidedInterviewPanel formTemplateId="t1" sessionId="s1" />);
    await screen.findByText("Ask three");
    expect(box()).toHaveValue("Replacement");
    type("was three");
    const reply = saved("three");
    await act(async () => replies[0](reply));
    cleanup();
    const kept = unsavedAnswers.read({ id: "s1", userId: "u1" }).answers.get("three");
    expect(kept?.answer).toBe("was three");
  });

  it("still says which answer it replaces after an entry was cleared and typed again", async () => {
    tier2[0] = question({ id: "q5_temperature", sequenceNumber: 6, text: "Ask four", type: "numeric" });
    given = [...given, { questionId: "q5_temperature", questionText: "Ask four", answer: "0x10", revision: "old" }];
    await open();
    const number = (value: string) => fireEvent.change(screen.getByRole("spinbutton"), { target: { value } });
    number("2");
    number("");
    number("21");
    go();
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ answer: 21, replaces: "old" });
    tier2[0] = ask("four", 6);
  });

  it("keeps the newest in the open page when this device has no room, and warns before it is lost", async () => {
    const told = vi.fn();
    const view = await open();
    view.rerender(<GuidedInterviewPanel formTemplateId="t1" sessionId="s1" onUnsavedChange={told} />);
    type("The older one");
    const leave = () => {
      const event = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(leave()).toBe(false);
    const full = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    type("The newest one");
    expect(told).toHaveBeenLastCalledWith(true, true);
    expect(leave()).toBe(true);
    // A reload never brings the older one back as if it were the newest.
    expect(window.sessionStorage.getItem("ra-interview-unsaved:u1:s1")).toBeNull();
    view.unmount();
    expect(leave()).toBe(false);
    full.mockRestore();
    await open();
    expect(box()).toHaveValue("The newest one");
    type("");
    expect(unsavedAnswers.read({ id: "s1", userId: "u1" }).answers.size).toBe(0);
  });

  it.each([
    ["no reply", () => Promise.reject(new TypeError("offline"))],
    ["a reply cut short", () => new Response('{"succ', { status: 200 })],
    ["a gateway's error", () => new Response("", { status: 502 })],
  ])("does not say an answer was not saved after %s", async (_, lost) => {
    answer = lost;
    await open();
    type("Tap");
    go();
    expect(await screen.findByRole("alert")).toHaveTextContent(/could not tell whether your answer was saved/);
    expect(box()).toHaveValue("Tap");
  });

  it("keeps what was typed for the person who is signed in", async () => {
    const whose = { id: "s1", userId: "u1" };
    const typed = { answers: new Map([["four", { answer: "Tap", problem: null, seen: null, edit: "e" }]]), followUp: null };
    unsavedAnswers.write(whose, typed);
    window.localStorage.setItem("ra-interview-autosave:s0", "{}");
    window.sessionStorage.setItem("ra-interview-start:{}", "key");
    keepOnlyInterviewCopiesOf("u1");
    // Nobody is known to have left these.
    expect(window.localStorage.getItem("ra-interview-autosave:s0")).toBeNull();
    window.localStorage.setItem("ra-interview-autosave:s1", "{}");
    window.sessionStorage.setItem("ra-interview-start:{}", "key");
    keepOnlyInterviewCopiesOf("u1");
    expect(window.localStorage.getItem("ra-interview-autosave:s1")).toBe("{}");
    expect(window.sessionStorage.getItem("ra-interview-start:{}")).toBe("key");
    expect(unsavedAnswers.read(whose).answers.size).toBe(1);
    keepOnlyInterviewCopiesOf("u2");
    expect(window.localStorage.getItem("ra-interview-autosave:s1")).toBeNull();
    expect(window.sessionStorage.getItem("ra-interview-start:{}")).toBeNull();
    expect(unsavedAnswers.read(whose).answers.size).toBe(0);

    unsavedAnswers.write(whose, typed);
    window.localStorage.setItem("ra-interview-autosave:s1", "{}");
    window.sessionStorage.setItem("something-else", "1");
    forgetInterviewCopies();
    expect(unsavedAnswers.read(whose).answers.size).toBe(0);
    expect(window.localStorage.getItem("ra-interview-autosave:s1")).toBeNull();
    expect(window.sessionStorage.getItem("something-else")).toBe("1");

    // Signed out in another tab, which can't reach this one's.
    unsavedAnswers.write(whose, typed);
    window.localStorage.setItem("ra-interview-signed-out", "another");
    expect(unsavedAnswers.read(whose).answers.size).toBe(0);
    // Whatever the clock says, what is typed after it is kept.
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    unsavedAnswers.write(whose, typed);
    clock.mockRestore();
    expect(unsavedAnswers.read(whose).answers.size).toBe(1);

    // Kept before sign-outs had names: both have a time.
    const older = (at: number) =>
      window.sessionStorage.setItem("ra-interview-unsaved:u1:s1", JSON.stringify({ at, answers: [...typed.answers] }));
    window.localStorage.setItem("ra-interview-signed-out", "2000");
    older(2_001);
    expect(unsavedAnswers.read(whose).answers.size).toBe(1);
    older(1_999);
    expect(unsavedAnswers.read(whose).answers.size).toBe(0);
    older(2_001);
    window.localStorage.setItem("ra-interview-signed-out", "another");
    expect(unsavedAnswers.read(whose).answers.size).toBe(0);
    window.localStorage.clear();
  });

  it("says which question is on the page, going back too", async () => {
    await open();
    expect(screen.getByText("Question 4 of 4")).toBeInTheDocument();
    back();
    expect(await screen.findByText("Question 3 of 4")).toBeInTheDocument();
    expect(screen.getByText("75% complete")).toBeInTheDocument();
  });

  it("asks again for a saved answer that cannot be right, showing what was there", async () => {
    const reading = question({ id: "four", sequenceNumber: 6, text: "Ask four", type: "numeric" });
    tier2[0] = { ...reading, id: "q5_temperature" };
    given = [...given, { questionId: "q5_temperature", questionText: "Ask four", answer: "0x10", revision: "old" }];
    await open();
    expect(screen.getByRole("alert")).toHaveTextContent(/needs correcting: 0x10/);
    fireEvent.change(screen.getByRole("spinbutton"), { target: { value: "21" } });
    // That was about what was there before.
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    go();
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ answer: 21, replaces: "old" });
    tier2[0] = ask("four", 6);
  });
});

it("shows a part of the interview as locked only when it has none of its questions", () => {
  const onUpgrade = vi.fn();
  const onQuestionSelect = vi.fn();
  const allQuestions = [5, 6, 9].map((n) => question({ id: `q${n}`, sequenceNumber: n }));
  render(
    <ProgressRing
      current={1} total={3} tier={1} allQuestions={allQuestions}
      onQuestionSelect={onQuestionSelect} onUpgrade={onUpgrade}
    />,
  );
  for (const tier of ["1", "2", "3"]) fireEvent.click(screen.getByRole("button", { name: tier }));
  expect(onQuestionSelect.mock.calls.flat()).toEqual(["q5", "q6", "q9"]);
  expect(onUpgrade).not.toHaveBeenCalled();
  fireEvent.click(screen.getAllByRole("button").at(-1)!);
  expect(onUpgrade).toHaveBeenCalledWith(4);
});
