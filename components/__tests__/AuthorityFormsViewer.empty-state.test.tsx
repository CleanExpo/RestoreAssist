// @vitest-environment jsdom
// RA-8959: production had zero authority form templates, and the create
// dialog told a customer to "run the seed script". A customer cannot do that.
// The empty state must say something true and useful with no internal tooling
// words, and a failed load must not be shown as "there are no templates".
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BRAND } from "@/lib/brand";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("react-hot-toast", () => ({
  default: { error: vi.fn(), success: vi.fn() },
}));

import AuthorityFormsViewer from "@/components/AuthorityFormsViewer";

const INTERNAL_WORDS = /seed|script|npx|prisma|database|populate/i;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function mockFetch(templatesResponse: () => Response) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/authority-forms/templates")) {
        return templatesResponse();
      }
      if (url.endsWith("/authority-forms/suggestions")) {
        return jsonResponse({ suggestions: [] });
      }
      return jsonResponse({ forms: [] });
    }),
  );
}

async function openCreateDialog() {
  const [createButton] = await screen.findAllByRole("button", {
    name: /create form/i,
  });
  fireEvent.click(createButton);
}

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("AuthorityFormsViewer empty template list (RA-8959)", () => {
  it("tells the customer templates are unavailable and how to reach support, with no internal tooling words", async () => {
    mockFetch(() => jsonResponse({ templates: [] }));
    render(<AuthorityFormsViewer reportId="report-1" />);
    await openCreateDialog();

    const emptyState = await screen.findByTestId("authority-templates-empty");
    expect(emptyState).toHaveTextContent(
      /no authority form templates are available/i,
    );
    expect(emptyState).toHaveTextContent(BRAND.company.supportEmail);
    expect(emptyState.textContent ?? "").not.toMatch(INTERNAL_WORDS);
    expect(document.body.textContent ?? "").not.toMatch(/seed script/i);
  });

  it("says the templates could not be loaded when the request fails, not that none exist", async () => {
    mockFetch(() => jsonResponse({ error: "Internal error" }, 500));
    render(<AuthorityFormsViewer reportId="report-1" />);
    await openCreateDialog();

    const failed = await screen.findByTestId("authority-templates-load-failed");
    expect(failed).toHaveTextContent(/couldn't load the authority form templates/i);
    expect(failed.textContent ?? "").not.toMatch(INTERNAL_WORDS);
    expect(
      screen.queryByTestId("authority-templates-empty"),
    ).not.toBeInTheDocument();
  });

  it("lists templates when there are some", async () => {
    mockFetch(() =>
      jsonResponse({
        templates: [{ id: "t1", name: "Authority to Proceed", code: "ATP" }],
      }),
    );
    render(<AuthorityFormsViewer reportId="report-1" />);
    await openCreateDialog();

    expect(await screen.findByText("Authority to Proceed")).toBeInTheDocument();
    expect(
      screen.queryByTestId("authority-templates-empty"),
    ).not.toBeInTheDocument();
  });
});
