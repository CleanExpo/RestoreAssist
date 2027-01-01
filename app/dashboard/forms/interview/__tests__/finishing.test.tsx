// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// An interview is only called completed once it has been saved as completed.

interface PanelProps {
  onComplete: (qa: object[], id: string) => void;
  onOpened: (interview: { sessionId: string; reportId: string | null; userId: string }) => void;
  onUnsavedChange: (unsaved: boolean, onlyHere: boolean) => void;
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
        <button type="button" onClick={() => props.onOpened({ sessionId: "s1", reportId: null, userId: "u1" })}>Open</button>
        <button type="button" onClick={() => props.onAnswersChange({ sessionId: "s1", answers: qa })}>Answer</button>
        <button type="button" onClick={() => props.onUnsavedChange(true, false)}>Type</button>
        <button type="button" onClick={() => props.onUnsavedChange(true, true)}>Type with no room</button>
      </>
    );
  },
  InterviewValidationPanel: function Checks() {
    const [ran, setRan] = useState(false);
    return ran ? <p>Looks consistent</p> : <button type="button" onClick={() => setRan(true)}>Checked</button>;
  },
  InterviewQuestionAnswerSummary: (
    await vi.importActual<object>("@/components/forms/guided-interview/InterviewQuestionAnswerSummary")
  )["InterviewQuestionAnswerSummary" as never],
}));

import { unsavedAnswers } from "@/components/forms/guided-interview/unsaved-answers";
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
    // Another page corrected it, which is why it was refused.
    .mockResolvedValueOnce(finished({ status: "IN_PROGRESS" }))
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
  // What this page last had is not shown as what is saved.
  expect(screen.queryByText("More than 50% (extensive damage)")).not.toBeInTheDocument();
  nothingYet();
  press("Try again");
  // Nor while it is tried again.
  expect(screen.getByText(/Finishing your interview/)).toBeInTheDocument();
  expect(screen.queryByText("More than 50% (extensive damage)")).not.toBeInTheDocument();
  expect(await screen.findByText(/One question still needs an answer/)).toBeInTheDocument();
  expect(screen.getByText(/answers below are saved/)).toBeInTheDocument();
  expect(screen.queryByText("More than 50% (extensive damage)")).not.toBeInTheDocument();
  nothingYet();
  press("Try again");
  await waitFor(() => expect(send).toHaveBeenCalledTimes(6));
  expect(await screen.findByText(/not finished yet/)).toBeInTheDocument();
  nothingYet();
  press("Try again");

  // Another page corrected it: the summary is of what is saved.
  expect(await screen.findByText("Interview completed.")).toBeInTheDocument();
  expect(screen.queryByText("More than 50% (extensive damage)")).not.toBeInTheDocument();
  expect(screen.getByText("saved-report")).toBeInTheDocument();
  expect(screen.getByText("Checked")).toBeInTheDocument();
  expect(window.localStorage.getItem("ra-interview-autosave:s1")).toBeNull();
  expect(send.mock.calls.map(([url]) => url)).toEqual(Array(7).fill("/api/interviews/s1"));
});

it("shows no answers as saved when it is refused and they can't be read", async () => {
  query = "formTemplateId=t1";
  send
    .mockResolvedValueOnce(Response.json({ error: { message: "One question is open." } }, { status: 409 }))
    .mockResolvedValueOnce(new Response("", { status: 503 }));
  render(<InterviewPage />);
  press("Finish");
  expect(await screen.findByText(/One question is open/)).toBeInTheDocument();
  expect(screen.getByText(/could not be read just now/)).toBeInTheDocument();
  expect(screen.queryByText("More than 50% (extensive damage)")).not.toBeInTheDocument();
});

it("is not finished on a reply that says it is still open", async () => {
  query = "formTemplateId=t1";
  send.mockImplementation(async () => finished({ status: "IN_PROGRESS", responses: [] }));
  render(<InterviewPage />);
  press("Finish");
  expect(await screen.findByText(/not finished yet/)).toBeInTheDocument();
  expect(screen.queryByText("Interview completed.")).not.toBeInTheDocument();
  expect(window.localStorage.getItem("ra-interview-autosave:s1")).toBe("{}");
});

it("can't tell whether one that is gone was finished", async () => {
  query = "formTemplateId=t1";
  send
    .mockRejectedValueOnce(new TypeError("offline"))
    .mockResolvedValueOnce(new Response("", { status: 404 }));
  render(<InterviewPage />);
  press("Finish");
  expect(await screen.findByText(/tell whether it was\s+finished/)).toBeInTheDocument();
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

const wait = () => {
  let arrive = (_: Response) => {};
  send.mockImplementationOnce(() => new Promise<Response>((resolve) => { arrive = resolve; }));
  return (r: Response) => act(async () => arrive(r));
};

it("keeps to the interview on the page when a download for another arrives late", async () => {
  query = "sessionId=s1";
  send.mockResolvedValueOnce(finished());
  const view = render(<InterviewPage />);
  await screen.findByText("saved-report");
  const arrive = wait();
  press(EXPORT);
  query = "sessionId=s2";
  send.mockResolvedValueOnce(finished({ reportId: "second-report" }));
  view.rerender(<InterviewPage />);
  await screen.findByText("second-report");
  await arrive(finished());
  expect(screen.getByText("second-report")).toBeInTheDocument();
  expect(screen.queryByText("saved-report")).not.toBeInTheDocument();
  expect(files).toHaveLength(0);
});

it("keeps to the interview on the page when another one's second try arrives late", async () => {
  query = "sessionId=s1";
  send.mockResolvedValueOnce(new Response("", { status: 503 }));
  const view = render(<InterviewPage />);
  const retry = await screen.findByRole("button", { name: "Retry" });
  const arrive = wait();
  fireEvent.click(retry);
  query = "sessionId=s2";
  send.mockResolvedValueOnce(finished({ reportId: "second-report" }));
  view.rerender(<InterviewPage />);
  await screen.findByText("second-report");
  await arrive(finished());
  expect(screen.getByText("second-report")).toBeInTheDocument();
});

it.each([
  ["at once", () => send.mockResolvedValueOnce(new Response("", { status: 404 }))],
  ["after a lost reply", () =>
    send.mockRejectedValueOnce(new TypeError("offline")).mockResolvedValueOnce(new Response("", { status: 404 }))],
])("says only that an interview can't be opened when it is not there, %s", async (_, replies) => {
  query = "formTemplateId=t1";
  replies();
  render(<InterviewPage />);
  press("Finish");
  expect(await screen.findByText(/can't be opened any more/)).toBeInTheDocument();
  expect(screen.queryByText(/Your answers are saved/)).not.toBeInTheDocument();
  expect(window.localStorage.getItem("ra-interview-autosave:s1")).toBe("{}");
  expect(screen.queryByText("More than 50% (extensive damage)")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: EXPORT })).not.toBeInTheDocument();
  press("Back to reports");
  expect(push).toHaveBeenCalledWith("/dashboard/reports");
});

it("opens nothing to look at a summary", async () => {
  query = "sessionId=s1";
  const arrive = wait();
  render(<InterviewPage />);
  expect(handlers).toHaveLength(0);
  await arrive(finished({ status: "ABANDONED" }));
  expect(push).toHaveBeenCalledWith("/dashboard/reports");
  expect(handlers).toHaveLength(0);
});

it("says how many questions an older finished interview left, in the download too", async () => {
  query = "sessionId=s1";
  send.mockImplementation(async () => finished({ unanswered: 12 }));
  render(<InterviewPage />);
  expect(await screen.findByText(/finished with 12 questions not answered/)).toBeInTheDocument();
  expect(screen.queryByText("Interview completed.")).not.toBeInTheDocument();
  press(EXPORT);
  await waitFor(() => expect(files).toHaveLength(1));
  expect(await downloaded()).toMatchObject({ questionsNotAnswered: 12 });
  press(/Open it to answer them/);
  expect(push).toHaveBeenCalledWith("/dashboard/interviews/s1");
});

it("does not keep what was found about answers that have changed since", async () => {
  query = "sessionId=s1";
  send.mockResolvedValueOnce(finished());
  render(<InterviewPage />);
  fireEvent.click(await screen.findByRole("button", { name: "Checked" }));
  expect(screen.getByText("Looks consistent")).toBeInTheDocument();
  send.mockResolvedValueOnce(
    finished({ responses: [{ questionId: "q3_affected_area", questionText: "How much?", answer: "gt_50" }] }),
  );
  press(EXPORT);
  expect(await screen.findByText("More than 50% (extensive damage)")).toBeInTheDocument();
  expect(screen.queryByText("Looks consistent")).not.toBeInTheDocument();
});

it("does not say everything is saved beside something that is not", async () => {
  query = "formTemplateId=t1";
  render(<InterviewPage />);
  press("Open");
  press("Answer");
  expect(screen.getByText("Saving…")).toBeInTheDocument();
  press("Type");
  expect(screen.getByText("Something you entered is not saved yet")).toBeInTheDocument();
  expect(screen.queryByText("Saving…")).not.toBeInTheDocument();
});

it("says when this device can't keep what was typed", () => {
  query = "formTemplateId=t1";
  render(<InterviewPage />);
  press("Type with no room");
  expect(screen.getByText(/this device can't keep it/)).toBeInTheDocument();
});

it("says an interview is completed once it is, whatever an earlier try at finishing it said", async () => {
  query = "formTemplateId=t1&sessionId=s1";
  send.mockResolvedValueOnce(
    Response.json({ error: { message: "One question still needs an answer." } }, { status: 409 }),
  );
  const view = render(<InterviewPage />);
  press("Finish");
  expect(await screen.findByText(/not finished yet/)).toBeInTheDocument();
  query = "sessionId=s1";
  send.mockResolvedValueOnce(finished());
  view.rerender(<InterviewPage />);
  expect(await screen.findByText("Interview completed.")).toBeInTheDocument();
  expect(screen.queryByText(/not finished yet/)).not.toBeInTheDocument();
});

it("goes from looking at an interview to answering it, and back", async () => {
  query = "sessionId=s1";
  send.mockImplementation(async () => finished());
  const view = render(<InterviewPage />);
  await screen.findByText("Interview completed.");
  query = "formTemplateId=t1&sessionId=s1";
  view.rerender(<InterviewPage />);
  expect(screen.getByTestId("panel")).toBeInTheDocument();
  expect(screen.queryByText("Interview completed.")).not.toBeInTheDocument();
  query = "sessionId=s1";
  view.rerender(<InterviewPage />);
  expect(await screen.findByText("Interview completed.")).toBeInTheDocument();
  expect(screen.queryByTestId("panel")).not.toBeInTheDocument();
});

it("keeps what was typed, and the newer copy, while a late finish was on its way", async () => {
  query = "formTemplateId=t1";
  const whose = { id: "s1", userId: "u1" };
  const draft = (answer: string, edit: string) => ({ answer, edit, problem: null, seen: null });
  unsavedAnswers.write(whose, { answers: new Map([["old", draft("Acme", "1")]]), followUp: null });
  render(<InterviewPage />);
  press("Open");
  const arrive = wait();
  press("Finish");
  unsavedAnswers.write(whose, {
    answers: new Map([["old", draft("Acme", "1")], ["new", draft("Typed since", "2")]]),
    followUp: null,
  });
  window.localStorage.setItem("ra-interview-autosave:s1", '{"newer":true}');
  await arrive(finished({ userId: "u1" }));
  expect([...unsavedAnswers.read(whose).answers.keys()]).toEqual(["new"]);
  expect(window.localStorage.getItem("ra-interview-autosave:s1")).toBe('{"newer":true}');
  window.sessionStorage.clear();
});
