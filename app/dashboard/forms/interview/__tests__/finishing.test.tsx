// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// An interview is only called completed once it has been saved as completed.

let query = "";
const push = vi.fn();
const router = { push, back: vi.fn() };
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  useSearchParams: () => new URLSearchParams(query),
}));
vi.mock("@/components/forms/guided-interview", async () => ({
  GuidedInterviewPanel: ({ onComplete }: { onComplete: (qa: object[], id: string) => void }) => (
    <button
      type="button"
      onClick={() => onComplete([{ questionId: "q3_affected_area", questionText: "How much?", answer: "gt_50" }], "s1")}
    >
      Finish
    </button>
  ),
  InterviewValidationPanel: () => null,
  InterviewQuestionAnswerSummary: (
    await vi.importActual<object>("@/components/forms/guided-interview/InterviewQuestionAnswerSummary")
  )["InterviewQuestionAnswerSummary" as never],
}));

import InterviewPage from "../page";

const send = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
beforeEach(() => {
  vi.stubGlobal("fetch", send);
  window.localStorage.setItem("ra-interview-autosave:s1", "{}");
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("says it is not finished until it is, and keeps this device's copy until then", async () => {
  query = "formTemplateId=t1";
  send
    .mockRejectedValueOnce(new TypeError("offline"))
    .mockResolvedValueOnce(
      Response.json({ error: { message: "One question still needs an answer." } }, { status: 409 }),
    )
    .mockResolvedValue(Response.json({ success: true }));
  render(<InterviewPage />);
  fireEvent.click(screen.getByRole("button", { name: "Finish" }));

  expect(await screen.findByText(/not finished yet/)).toBeInTheDocument();
  expect(screen.queryByText("Interview completed.")).not.toBeInTheDocument();
  expect(screen.getByText("More than 50% (extensive damage)")).toBeInTheDocument();
  expect(window.localStorage.getItem("ra-interview-autosave:s1")).toBe("{}");

  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByText(/One question still needs an answer/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByText("Interview completed.")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
  expect(window.localStorage.getItem("ra-interview-autosave:s1")).toBeNull();
  expect(send.mock.calls.map(([url]) => url)).toEqual(Array(3).fill("/api/interviews/s1"));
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
