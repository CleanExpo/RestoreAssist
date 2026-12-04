// @vitest-environment jsdom
import { describe, expect, it, vi, beforeEach } from "vitest";
import "@testing-library/jest-dom/vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { AiProviderBanner } from "../AiProviderBanner";
import { buildAiProviderOnboardingStep } from "@/lib/onboarding/ai-provider-step";

const fetchMock = vi.fn();
global.fetch = fetchMock as unknown as typeof fetch;

const pathname = vi.fn(() => "/dashboard");
vi.mock("next/navigation", () => ({
  usePathname: () => pathname(),
}));

const missingKey = {
  isComplete: false,
  incompleteSteps: ["ai_provider"],
  nextStep: "ai_provider",
  steps: {
    ai_provider: {
      completed: false,
      required: true,
      title: "Add your Anthropic or OpenAI API key",
      description: "required",
      route: "/dashboard/settings/ai-providers",
    },
  },
};

beforeEach(() => {
  fetchMock.mockReset();
  pathname.mockReturnValue("/dashboard");
});

describe("AiProviderBanner", () => {
  it("renders nothing until the status call resolves", () => {
    fetchMock.mockReturnValueOnce(new Promise(() => {}));
    const { container } = render(<AiProviderBanner />);
    expect(container.firstChild).toBeNull();
    expect(screen.queryByText(/needs your own AI key/)).not.toBeInTheDocument();
  });

  it("renders nothing when the status call fails", async () => {
    fetchMock.mockRejectedValueOnce(new Error("network down"));
    const { container } = render(<AiProviderBanner />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(container.firstChild).toBeNull();
  });

  it("renders nothing when the status call is not ok", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      json: async () => missingKey,
    });
    const { container } = render(<AiProviderBanner />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(container.firstChild).toBeNull();
  });

  it("renders nothing when the AI key step is already complete", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        ...missingKey,
        isComplete: true,
        incompleteSteps: [],
        steps: {
          ai_provider: { ...missingKey.steps.ai_provider, completed: true, required: false },
        },
      }),
    });
    const { container } = render(<AiProviderBanner />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(container.firstChild).toBeNull();
  });

  // RA-8908: Basic reports use no AI, so no state this banner shows in may say
  // that reports, as a whole, fail without a key.
  it("says what the key adds, and that Basic reports need none, when the key is missing", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => missingKey,
    });
    render(<AiProviderBanner />);
    await waitFor(() =>
      expect(
        screen.getByText("AI report generation needs your own AI key"),
      ).toBeInTheDocument(),
    );
    expect(
      screen.getByText(/Basic reports do not use AI and do not need a key/),
    ).toBeInTheDocument();
    expect(screen.getByRole("status").textContent).not.toMatch(
      /reports will not generate|generating a report fails/i,
    );
    expect(screen.getByRole("link", { name: "Add AI key" })).toHaveAttribute(
      "href",
      "/dashboard/settings/ai-providers",
    );
    expect(screen.queryByText(/Add your Anthropic or OpenAI API key/)).not.toBeInTheDocument();
  });

  it("says the stored key was rejected and offers Replace key, not Add AI key (RA-7428)", async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        ...missingKey,
        steps: {
          ai_provider: {
            ...missingKey.steps.ai_provider,
            // The step the status route really builds for this state.
            ...buildAiProviderOnboardingStep({
              hasByokKey: false,
              canUsePlatformTrial: false,
              rejectedKey: {
                provider: "ANTHROPIC",
                rejectedAt: new Date("2026-08-25T00:00:00Z"),
              },
            }),
          },
        },
      }),
    });
    render(<AiProviderBanner />);
    await waitFor(() =>
      expect(
        screen.getByText(/Your Anthropic key was rejected on 25 Aug 2026/),
      ).toBeInTheDocument(),
    );
    expect(screen.getByRole("link", { name: "Replace key" })).toHaveAttribute(
      "href",
      "/dashboard/settings/ai-providers?provider=ANTHROPIC",
    );
    expect(
      screen.getByText(/Basic reports do not need a key/),
    ).toBeInTheDocument();
    expect(screen.getByRole("status").textContent).not.toMatch(
      /to generate reports/i,
    );
    expect(screen.queryByText(/needs your own AI key/)).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Add AI key" })).not.toBeInTheDocument();
    expect(screen.queryByText(/add your AI key/i)).not.toBeInTheDocument();
  });

  it("stays hidden on the AI-providers settings page", async () => {
    pathname.mockReturnValue("/dashboard/settings/ai-providers");
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => missingKey,
    });
    const { container } = render(<AiProviderBanner />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(container.firstChild).toBeNull();
  });
});
