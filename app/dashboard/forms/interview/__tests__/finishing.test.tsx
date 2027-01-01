// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// An interview is only called completed once it has been saved as completed.

interface PanelProps {
  onComplete: (qa: object[], id: string) => void;
  onOpened: (interview: { sessionId: string; reportId: string | null }) => void;
  onAnswersChange: (payload: { sessionId: string; answers: object[] }) => void;
}
let panels = 0;
const handlers: unknown[] = [];
const toasts = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock("react-hot-toast", () => ({ default: toasts }));
let query = "";
const push = vi.fn();
const router = { push, back: vi.fn() };
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  useSearchParams: () => new URLSearchParams(query),
}));
vi.mock("@/components/forms/guided-interview", async () => ({
  GuidedInterviewPanel: function Panel(props: PanelProps) {
    const [mount] = useState(() => `panel ${++panels}`);
    handlers.push(props.onAnswersChange);
    const qa = [{ questionId: "q3_affected_area", questionText: "How much?", answer: "gt_50" }];
    return (
      <>
        <p data-testid="panel">{mount}</p>
        <button type="button" onClick={() => props.onComplete(qa, "s1")}>Finish</button>
        <button type="button" onClick={() => props.onOpened({ sessionId: "s1", reportId: null })}>Open</button>
        <button type="button" onClick={() => props.onAnswersChange({ sessionId: "s1", answers: qa })}>Answer</button>
      </>
    );
  },
  InterviewValidationPanel: () => <p>Checked</p>,
  InterviewQuestionAnswerSummary: (
    await vi.importActual<object>("@/components/forms/guided-interview/InterviewQuestionAnswerSummary")
  )["InterviewQuestionAnswerSummary" as never],
}));

import InterviewPage from "../page";

const send = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
beforeEach(() => {
  vi.stubGlobal("fetch", send);
  files.length = 0;
  handlers.length = 0;
  vi.stubGlobal("URL", Object.assign(URL, {
    createObjectURL: (file: Blob) => (files.push(file), "blob:x"),
    revokeObjectURL: () => {},
  }));
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  window.localStorage.setItem("ra-interview-autosave:s1", "{}");
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  send.mockReset();
  toasts.error.mockClear();
});

const finished = (over: object = {}) =>
  Response.json({
    session: {
      status: "COMPLETED",
      reportId: "saved-report",
      responses: [{ questionId: "q3_affected_area", questionText: "How much?", answer: "0_10" }],
      ...over,
    },
  });
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const EXPORT = /Export|Download/;
const files: Blob[] = [];
const downloaded = async () => {
  const text = await new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.readAsText(files.at(-1)!);
  });
  return JSON.parse(String(text));
};

it("says it is not finished until it is, and keeps this device's copy until then", async () => {
  query = "formTemplateId=t1&reportId=link-report";
  send
    // The answer to the first try is lost, and then what is saved can't be read.
    .mockRejectedValueOnce(new TypeError("offline"))
    .mockRejectedValueOnce(new TypeError("offline"))
    .mockResolvedValueOnce(
      Response.json({ error: { message: "One question still needs an answer." } }, { status: 409 }),
    )
    // Lost again, and this time it is read: it was not finished.
    .mockResolvedValueOnce(new Response("", { status: 503 }))
    .mockResolvedValueOnce(finished({ status: "IN_PROGRESS" }))
    .mockResolvedValueOnce(finished());
  render(<InterviewPage />);
  press("Finish");

  const nothingYet = () => {
    expect(screen.queryByText("Interview completed.")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: EXPORT })).not.toBeInTheDocument();
    expect(screen.queryByText("Checked")).not.toBeInTheDocument();
    expect(window.localStorage.getItem("ra-interview-autosave:s1")).toBe("{}");
  };
  expect(await screen.findByText(/could not tell whether this was finished/)).toBeInTheDocument();
  expect(screen.queryByText(/not finished yet/)).not.toBeInTheDocument();
  expect(screen.getByText("More than 50% (extensive damage)")).toBeInTheDocument();
  nothingYet();
  press("Try again");
  expect(await screen.findByText(/One question still needs an answer/)).toBeInTheDocument();
  nothingYet();
  press("Try again");
  await waitFor(() => expect(send).toHaveBeenCalledTimes(5));
  expect(await screen.findByText(/not finished yet/)).toBeInTheDocument();
  nothingYet();
  press("Try again");

  // Another page corrected it: the summary is of what is saved.
  expect(await screen.findByText("Interview completed.")).toBeInTheDocument();
  expect(screen.queryByText("More than 50% (extensive damage)")).not.toBeInTheDocument();
  expect(screen.getByText("saved-report")).toBeInTheDocument();
  expect(screen.getByText("Checked")).toBeInTheDocument();
  expect(window.localStorage.getItem("ra-interview-autosave:s1")).toBeNull();
  expect(send.mock.calls.map(([url]) => url)).toEqual(Array(6).fill("/api/interviews/s1"));
});

it("takes a lost reply for finished when what is saved says so", async () => {
  query = "formTemplateId=t1";
  send.mockRejectedValueOnce(new TypeError("offline")).mockResolvedValueOnce(finished());
  render(<InterviewPage />);
  press("Finish");
  expect(await screen.findByText("Interview completed.")).toBeInTheDocument();
});

it("downloads what is saved when it is asked for, and nothing once it was opened again", async () => {
  query = "sessionId=s1";
  send.mockResolvedValueOnce(finished({ responses: [] }));
  render(<InterviewPage />);
  await screen.findByText("Interview completed.");
  send.mockResolvedValueOnce(finished());
  press(EXPORT);
  await waitFor(() => expect(files).toHaveLength(1));
  expect(await downloaded()).toMatchObject({
    reportId: "saved-report",
    interviewSummary: [{ question: "How much?", answer: expect.stringMatching(/10%/) }],
  });
  send.mockResolvedValueOnce(finished({ status: "IN_PROGRESS" }));
  press(EXPORT);
  await waitFor(() => expect(toasts.error).toHaveBeenCalledWith(expect.stringMatching(/Nothing was downloaded/)));
  expect(files).toHaveLength(1);
});

it("offers the report it is saved with, and not one the link names", async () => {
  query = "formTemplateId=t1&reportId=link-report";
  send.mockResolvedValueOnce(finished({ reportId: null }));
  render(<InterviewPage />);
  press("Open");
  expect(screen.queryByText("link-report")).not.toBeInTheDocument();
  press("Finish");
  await screen.findByText("Interview completed.");
  expect(screen.queryByText("link-report")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /Go to report/i })).not.toBeInTheDocument();
});

it("gives each interview a panel of its own, and keeps the one a new interview began on", () => {
  query = "formTemplateId=t1";
  const view = render(<InterviewPage />);
  const mine = screen.getByTestId("panel").textContent;
  press("Open");
  // The link now names the interview that was just started.
  query = "formTemplateId=t1&sessionId=s1";
  view.rerender(<InterviewPage />);
  expect(screen.getByTestId("panel")).toHaveTextContent(mine!);
  query = "formTemplateId=t1&sessionId=s2";
  view.rerender(<InterviewPage />);
  expect(screen.getByTestId("panel")).not.toHaveTextContent(mine!);
});

it("does not call for another save each time the page is drawn", () => {
  query = "formTemplateId=t1";
  const view = render(<InterviewPage />);
  press("Answer");
  view.rerender(<InterviewPage />);
  expect(new Set(handlers).size).toBe(1);
  expect(handlers.length).toBeGreaterThan(1);
});

it("shows a finished interview as it was answered, after a failed load", async () => {
  query = "sessionId=s1";
  send.mockResolvedValueOnce(new Response("", { status: 503 })).mockResolvedValue(
    Response.json({
      session: {
        status: "COMPLETED",
        responses: [{ questionId: "ai-suggestion-1", questionText: "Policy?", answer: "12345678901234567" }],
        ruledOut: [{ questionId: "q7_structural_damage", questionText: "Ruled out?", answer: "yes" }],
      },
    }),
  );
  render(<InterviewPage />);
  fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
  expect(await screen.findByText("12345678901234567")).toBeInTheDocument();
  expect(screen.queryByText("Ruled out?")).not.toBeInTheDocument();
});
