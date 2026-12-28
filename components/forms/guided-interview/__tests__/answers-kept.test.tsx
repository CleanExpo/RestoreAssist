// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { Question } from "@/lib/interview";
import { AISuggestedQuestion, type AISuggestedQuestionProps } from "../AISuggestedQuestion";
import { QuestionCard } from "../QuestionCard";

// What somebody typed stays on the page until it has been saved.

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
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
  const panel = (n: number) => (
    <AISuggestedQuestion sessionId="s" answeredQuestions={answered(n)} remainingQuestions={[]} onAccept={onAccept} />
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
