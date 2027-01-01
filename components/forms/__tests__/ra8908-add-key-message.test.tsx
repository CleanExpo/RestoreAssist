// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

// RA-8908 - a control that is refused for want of the business's own AI key
// must say so, never a generic failure or an unrelated upgrade prompt.

vi.mock("next-auth/react", () => ({
  useSession: () => ({
    data: { user: { id: "u_1", name: "Jamie" } },
    status: "authenticated",
  }),
}));
vi.mock("next/image", () => ({ default: () => null }));
vi.mock("react-markdown", () => ({
  default: ({ children }: { children: string }) => <div>{children}</div>,
}));
vi.mock("react-hot-toast", () => ({
  default: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

import { InterviewValidationPanel } from "@/components/forms/guided-interview/InterviewValidationPanel";
import Chatbot from "@/components/Chatbot";
import { importSketchUserMessage } from "@/lib/sketch/import-sketch-user-message";
import { synopsisErrorMessage } from "@/lib/reports/synopsis-error-message";
import AutoClassifyPanel from "@/components/inspection/AutoClassifyPanel";
import toast from "react-hot-toast";

const ADD_KEY =
  "No active ANTHROPIC API key configured for this workspace. Add your own key in Workspace Settings -> AI Providers.";
const ENVELOPE = { error: { code: "PAYMENT_REQUIRED", message: ADD_KEY } };

Element.prototype.scrollIntoView = vi.fn();

const refuse = () =>
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: unknown, init?: RequestInit) =>
      init?.method === "POST"
        ? new Response(JSON.stringify(ENVELOPE), { status: 402 })
        : new Response(JSON.stringify({ messages: [] }), { status: 200 }),
    ),
  );

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("refused AI controls say how to fix it", () => {
  it("interview validation", async () => {
    refuse();
    render(
      <InterviewValidationPanel
        sessionId="s1"
        questionsAndAnswers={[
          { questionId: "q1", questionText: "Q", answer: "A" },
        ]}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Run AS-IICRC S500/i }));
    expect(await screen.findByText(ADD_KEY)).toBeInTheDocument();
    expect(screen.queryByText(/active subscription/i)).not.toBeInTheDocument();
  });

  it("help chat, in the reply as well as the toast", async () => {
    refuse();
    render(<Chatbot />);
    fireEvent.click(await screen.findByLabelText(/Open Margot/i));
    fireEvent.change(await screen.findByPlaceholderText(/Type or speak/i), {
      target: { value: "hello" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Send message/i }));
    expect(await screen.findByText(ADD_KEY)).toBeInTheDocument();
    expect(screen.queryByText(/try again later/i)).not.toBeInTheDocument();
  });

  it("water category auto-classify", async () => {
    refuse();
    vi.mocked(toast.error).mockClear(); // the chat test toasts the same text
    render(<AutoClassifyPanel inspectionId="i1" />);
    fireEvent.click(screen.getByRole("button", { name: /Auto-classify/i }));
    await vi.waitFor(() => expect(toast.error).toHaveBeenCalledWith(ADD_KEY));
  });

  it("floor plan import from an image", () => {
    expect(importSketchUserMessage(402, ENVELOPE)).toBe(ADD_KEY);
  });

  it("report synopsis", () => {
    expect(synopsisErrorMessage({ error: "KEY_MISSING" })).toMatch(
      /add your own anthropic api key/i,
    );
    expect(synopsisErrorMessage(ENVELOPE)).toBe(ADD_KEY);
    expect(synopsisErrorMessage({})).toBe("Could not generate the synopsis");
  });
});
