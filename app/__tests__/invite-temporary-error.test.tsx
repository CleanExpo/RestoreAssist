// @vitest-environment jsdom
// UNI-4170: during a rate limit or outage the team invite page showed only
// "Failed to load invite" with no way to retry. Third token page of the same
// kind as UNI-4168 and UNI-4169, so it calls the same rule (linkReplyKind).
import { render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useParams: () => ({ token: "a".repeat(48) }),
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(""),
}));

vi.mock("next-auth/react", () => ({
  signIn: vi.fn(),
  useSession: () => ({ update: vi.fn() }),
}));

vi.mock("react-hot-toast", () => ({ default: { error: vi.fn() } }));

import InvitePage from "@/app/invite/[token]/page";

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

describe("Invite page, temporary errors (UNI-4170)", () => {
  it.each([429, 500, 503])("a %i reply offers a retry", async (status) => {
    replyWith(status, "Internal server error");
    render(<InvitePage />);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /try again/i })).toBeInTheDocument(),
    );
    expect(screen.getByText(/problem on our side/i)).toBeInTheDocument();
    expect(screen.queryByText(/internal server error/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/no longer available/i)).not.toBeInTheDocument();
  });

  it("a 404 reply still shows the server's reason, with no retry (control)", async () => {
    replyWith(404, "Invite not found");
    render(<InvitePage />);
    await waitFor(() => expect(screen.getByText("Invite not found")).toBeInTheDocument());
    expect(screen.queryByRole("button", { name: /try again/i })).not.toBeInTheDocument();
  });

  it("a 410 reply still shows the server's reason (control)", async () => {
    replyWith(410, "This invite has already been used. Please sign in instead.");
    render(<InvitePage />);
    await waitFor(() =>
      expect(screen.getByText(/already been used/i)).toBeInTheDocument(),
    );
  });

  // Release-gate sweep (Cursor, 21/12/2026): a fetch that throws (network down)
  // is the same temporary failure and must offer the same retry.
  it("a network failure offers a retry, not a dead end", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    render(<InvitePage />);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /try again/i })).toBeInTheDocument(),
    );
    expect(screen.getByText(/problem on our side/i)).toBeInTheDocument();
  });
});
