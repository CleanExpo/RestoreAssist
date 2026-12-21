// @vitest-environment jsdom
// UNI-4169: a rate limit or a server error on /invoices/public/<token> is
// temporary. The restorer's client must not be told the link is invalid or
// sent back to the business for a new link, and must not see a raw
// "Internal server error". Only 404 and 410 mean the link itself is bad.
import "@testing-library/jest-dom/vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useParams: () => ({ token: "invoice-token" }),
}));

import PublicInvoicePage from "@/app/invoices/public/[token]/page";

function replyWith(status: number, message: string) {
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok: false,
      status,
      json: async () => ({ error: { code: "X", message } }),
    }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("PublicInvoicePage, temporary errors (UNI-4169)", () => {
  it.each([429, 500, 503])(
    "a %i reply says the problem is temporary and offers a retry",
    async (status) => {
      replyWith(status, "Internal server error");
      render(<PublicInvoicePage />);
      await waitFor(() =>
        expect(
          screen.getByRole("button", { name: /try again/i }),
        ).toBeInTheDocument(),
      );
      expect(screen.getByText(/problem on our side/i)).toBeInTheDocument();
      // The page cannot know the link is good during an outage (UNI-4170).
      expect(screen.queryByText(/link is fine/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/for a new link/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/invalid or has expired/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/internal server error/i)).not.toBeInTheDocument();
    },
  );

  it.each([404, 410])(
    "a %i reply still sends the client back to the business (control)",
    async (status) => {
      replyWith(status, "Invoice not found");
      render(<PublicInvoicePage />);
      await waitFor(() =>
        expect(screen.getByText(/for a new link/i)).toBeInTheDocument(),
      );
      expect(
        screen.queryByRole("button", { name: /try again/i }),
      ).not.toBeInTheDocument();
    },
  );

  // Release-gate sweep (Cursor P1, 21/12/2026): a fetch that throws (network
  // down) told the client to contact the business for a new link.
  it("a network failure offers a retry and never asks for a new link", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    render(<PublicInvoicePage />);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /try again/i })).toBeInTheDocument(),
    );
    expect(screen.getByText(/problem on our side/i)).toBeInTheDocument();
    expect(screen.queryByText(/for a new link/i)).not.toBeInTheDocument();
  });
});
