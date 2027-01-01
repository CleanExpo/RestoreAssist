// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom/vitest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { push, signIn, updateSession, toastError, search } = vi.hoisted(() => ({
  push: vi.fn(),
  signIn: vi.fn(),
  updateSession: vi.fn(),
  toastError: vi.fn(),
  search: { value: "" },
}));

vi.mock("next/navigation", () => ({
  useParams: () => ({ token: "a".repeat(48) }),
  useRouter: () => ({ push }),
  useSearchParams: () => new URLSearchParams(search.value),
}));

vi.mock("next-auth/react", () => ({
  signIn,
  useSession: () => ({ update: updateSession }),
}));

vi.mock("react-hot-toast", () => ({
  default: { error: toastError },
}));

vi.mock("@/components/invite/InviteIdentityStep", () => ({
  InviteIdentityStep: ({ onContinue }: { onContinue: (value: unknown) => void }) => (
    <button
      onClick={() =>
        onContinue({
          name: "Field Technician",
          password: "not-a-real-password",
          phone: "0412345678",
          headshotDataUrl: "data:image/png;base64,AA==",
        })
      }
    >
      Continue identity
    </button>
  ),
}));

vi.mock("@/components/invite/InviteTermsStep", () => ({
  InviteTermsStep: ({
    onSubmit,
    error,
  }: {
    onSubmit: (value: unknown) => void;
    error?: string | null;
  }) => (
    <div>
      {error && <p role="alert">{error}</p>}
      <button
        onClick={() =>
          onSubmit({ acceptedTerms: true, acceptedChainOfCustody: true })
        }
      >
        Accept invitation
      </button>
    </div>
  ),
}));

import InviteAcceptPage from "../invite/[token]/page";

describe("InviteAcceptPage session claims", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    search.value = "";
    signIn.mockResolvedValue({ ok: true });
    updateSession.mockResolvedValue({});
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            email: "technician@example.com",
            role: "USER",
            roleLabel: "Field Technician",
            organizationName: "Example Restoration",
            inviterName: "Admin",
            expiresAt: "2026-09-01T00:00:00.000Z",
          }),
        })
        .mockResolvedValueOnce({ ok: true, json: async () => ({ ok: true }) }),
    );
  });

  it("refreshes the accepted technician's JWT before dashboard navigation", async () => {
    render(<InviteAcceptPage />);

    fireEvent.click(await screen.findByRole("button", { name: "Continue identity" }));
    fireEvent.click(screen.getByRole("button", { name: "Accept invitation" }));

    // A technician (role USER) lands on Field Mode.
    await waitFor(() => expect(push).toHaveBeenCalledWith("/dashboard/field"));
    expect(signIn).toHaveBeenCalledWith("credentials", {
      email: "technician@example.com",
      password: "not-a-real-password",
      redirect: false,
    });
    expect(updateSession).toHaveBeenCalledTimes(1);
    expect(updateSession.mock.invocationCallOrder[0]).toBeLessThan(
      push.mock.invocationCallOrder[0],
    );
  });

  it("reports the committed invite and routes safely to login when session refresh fails", async () => {
    updateSession.mockRejectedValueOnce(new Error("session refresh unavailable"));
    render(<InviteAcceptPage />);

    fireEvent.click(await screen.findByRole("button", { name: "Continue identity" }));
    fireEvent.click(screen.getByRole("button", { name: "Accept invitation" }));

    await waitFor(() =>
      expect(push).toHaveBeenCalledWith(
        "/login?email=technician%40example.com&inviteAccepted=1",
      ),
    );
    expect(toastError).toHaveBeenCalledWith(
      "Invitation accepted, but your session could not be refreshed. Please sign in again.",
    );
    expect(push).not.toHaveBeenCalledWith("/dashboard/field");
  });

  it("ignores an inherited error key such as ?error=__proto__", async () => {
    search.value = "error=__proto__";
    render(<InviteAcceptPage />);

    // The page renders the invite instead of crashing on an object child.
    expect(
      await screen.findByRole("button", { name: "Continue identity" }),
    ).toBeInTheDocument();
  });

  it("still explains a known error key", async () => {
    search.value = "error=signin";
    render(<InviteAcceptPage />);

    expect(
      await screen.findByText(
        "Google sign-in did not finish. Try again, or create a password below.",
      ),
    ).toBeInTheDocument();
  });

  it("renders a structured preview error message instead of an object", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce({
        ok: false,
        // The route answers 410 for an expired invite (app/api/invites/[token]).
        status: 410,
        json: async () => ({
          error: { code: "INVITE_EXPIRED", message: "This invitation has expired" },
        }),
      }),
    );

    render(<InviteAcceptPage />);

    expect(await screen.findByText("This invitation has expired")).toBeInTheDocument();
    expect(screen.queryByText("[object Object]")).not.toBeInTheDocument();
  });

  it("joins the technician and warns when the headshot did not save", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            email: "technician@example.com",
            role: "USER",
            roleLabel: "Field Technician",
            organizationName: "Example Restoration",
            inviterName: "Admin",
            expiresAt: "2026-09-01T00:00:00.000Z",
          }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            success: true,
            headshotSaved: false,
            warning:
              "Your photo did not save. You can add it later from your profile.",
          }),
        }),
    );

    render(<InviteAcceptPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Continue identity" }));
    fireEvent.click(screen.getByRole("button", { name: "Accept invitation" }));

    await waitFor(() => expect(push).toHaveBeenCalledWith("/dashboard/field"));
    expect(toastError).toHaveBeenCalledWith(
      "Your photo did not save. You can add it later from your profile.",
      expect.objectContaining({ duration: 8000 }),
    );
    expect(signIn).toHaveBeenCalled();
  });

  it("shows a structured acceptance error message on the page instead of an object (RA-8962)", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            email: "technician@example.com",
            role: "USER",
            roleLabel: "Field Technician",
            organizationName: "Example Restoration",
            inviterName: "Admin",
            expiresAt: "2026-09-01T00:00:00.000Z",
          }),
        })
        .mockResolvedValueOnce({
          ok: false,
          json: async () => ({
            error: { code: "INVITE_USED", message: "This invitation was already used" },
          }),
        }),
    );

    render(<InviteAcceptPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Continue identity" }));
    fireEvent.click(screen.getByRole("button", { name: "Accept invitation" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This invitation was already used",
    );
    expect(document.body.textContent).not.toContain("[object Object]");
  });
});
