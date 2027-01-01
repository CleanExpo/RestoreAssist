// @vitest-environment jsdom
// UNI-4168: only "not found" and "gone" mean the capture link is invalid.
// A rate limit or a server error is temporary: the homeowner's link is fine,
// so the page must not tell them to ask their assessor for a new one.
import "@testing-library/jest-dom/vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("next/navigation", () => ({
  useParams: () => ({ token: "tok123" }),
}));

vi.mock("@/components/sketch/SketchEditorV2", () => ({
  SketchEditorV2: () => <div data-testid="editor" />,
}));

import HomeownerCapturePage from "../page";

function replyWith(status: number) {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok: false,
      status,
      json: async () => ({ error: "x" }),
    }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("Homeowner /capture/[token] page, temporary errors (UNI-4168)", () => {
  it.each([429, 500, 502, 503])(
    "a %i reply says the problem is temporary and offers a retry, never 'isn't valid'",
    async (status) => {
      replyWith(status);
      render(<HomeownerCapturePage />);
      await waitFor(() =>
        expect(
          screen.getByRole("button", { name: /try again/i }),
        ).toBeInTheDocument(),
      );
      expect(screen.queryByText(/isn.t valid/i)).not.toBeInTheDocument();
      expect(
        screen.queryByText(/ask your assessor for a new/i),
      ).not.toBeInTheDocument();
      expect(screen.getByRole("alert")).toHaveTextContent(/problem on our side/i);
      // The page cannot know the link is good during an outage (UNI-4170).
      expect(screen.queryByText(/link is fine/i)).not.toBeInTheDocument();
      expect(screen.queryByTestId("editor")).not.toBeInTheDocument();
    },
  );

  it.each([404, 410])(
    "a %i reply still says the link is not valid (control)",
    async (status) => {
      replyWith(status);
      render(<HomeownerCapturePage />);
      await waitFor(() =>
        expect(screen.getByText(/isn.t valid/i)).toBeInTheDocument(),
      );
      expect(
        screen.queryByRole("button", { name: /try again/i }),
      ).not.toBeInTheDocument();
    },
  );
});
