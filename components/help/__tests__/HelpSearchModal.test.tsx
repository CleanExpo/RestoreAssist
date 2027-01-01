// @vitest-environment jsdom
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import "@testing-library/jest-dom/vitest";
import HelpSearchModal from "../HelpSearchModal";

const INDEX = [
  {
    slug: "first-inspection",
    category: "getting-started",
    title: "Your first inspection",
    audience: ["tradie"],
    aiSummary: "Walkthrough.",
    userIntents: ["how do I start an inspection"],
    readTimeMin: 5,
  },
  {
    slug: "photo-cocoa",
    category: "inspections",
    title: "Photo chain-of-custody",
    audience: ["tradie"],
    aiSummary: "How photo cocoa works.",
    userIntents: ["how to take a photo"],
    readTimeMin: 3,
  },
];

beforeEach(() => {
  global.fetch = vi.fn().mockResolvedValue({
    ok: true,
    json: async () => INDEX,
  }) as any;
});

describe("HelpSearchModal", () => {
  it("does not render initially", () => {
    render(<HelpSearchModal />);
    expect(screen.queryByPlaceholderText(/search/i)).not.toBeInTheDocument();
  });

  it("leaves Cmd/Ctrl+K to global search and closes on Escape", () => {
    render(<HelpSearchModal />);
    for (const modifier of [{ metaKey: true }, { ctrlKey: true }]) {
      fireEvent.keyDown(window, { key: "k", ...modifier });
      expect(screen.queryByPlaceholderText(/search/i)).not.toBeInTheDocument();
    }
    fireEvent(window, new CustomEvent("open-help-search"));
    expect(screen.getByPlaceholderText(/search/i)).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByPlaceholderText(/search/i)).not.toBeInTheDocument();
  });

  it("returns fuzzy results matching 'photo'", async () => {
    render(<HelpSearchModal />);
    fireEvent(window, new CustomEvent("open-help-search"));
    const input = screen.getByPlaceholderText(/search/i);
    fireEvent.change(input, { target: { value: "photo" } });
    await waitFor(() => {
      expect(screen.getByText(/photo chain-of-custody/i)).toBeInTheDocument();
    });
  });
});
