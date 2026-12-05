// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

// RA-8908 - this card loads by itself, so a business without its own AI key
// must see a quiet explanation, not an error toast it did nothing to cause.

const toastError = vi.fn();
vi.mock("react-hot-toast", () => ({
  default: { error: (...a: unknown[]) => toastError(...a), success: vi.fn() },
}));

import AINarrativeCard from "../AINarrativeCard";

const answer = (status: number, body: unknown) =>
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify(body), { status })),
  );

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  toastError.mockClear();
});

describe("AI narrative card", () => {
  it("shows a quiet add-your-key state with a link and no toast", async () => {
    answer(402, { error: "No key", code: "AI_KEY_REQUIRED" });
    render(<AINarrativeCard />);
    expect(
      await screen.findByText(/add your own ai key/i),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /ai providers/i })).toHaveAttribute(
      "href",
      "/dashboard/settings/ai-providers",
    );
    expect(screen.queryByText(/couldn.t load/i)).not.toBeInTheDocument();
    expect(toastError).not.toHaveBeenCalled();
  });

  it("still reports any other failure", async () => {
    answer(500, { error: "Server fault" });
    render(<AINarrativeCard />);
    expect(await screen.findByText(/couldn.t load/i)).toBeInTheDocument();
    expect(toastError).toHaveBeenCalled();
  });
});
