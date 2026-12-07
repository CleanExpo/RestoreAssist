// @vitest-environment jsdom
/**
 * RA-8962 / RA-8963: the whole invitation page, walked as a new technician.
 * Lives under components/ because the unit config only collects app/invite
 * tests that are .ts, and this one renders JSX.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import InviteAcceptPage from "@/app/invite/[token]/page";

const TOKEN = "t".repeat(48);
const push = vi.fn();
const toastError = vi.fn();
const signInMock = vi.fn();
let search = "";

vi.mock("next/navigation", () => ({
  useParams: () => ({ token: TOKEN }),
  useSearchParams: () => new URLSearchParams(search),
  useRouter: () => ({ push }),
}));
vi.mock("next-auth/react", () => ({
  signIn: (...a: unknown[]) => signInMock(...a),
  useSession: () => ({ update: vi.fn().mockResolvedValue(null) }),
}));
vi.mock("react-hot-toast", () => ({
  default: { error: (...a: unknown[]) => toastError(...a) },
}));
vi.mock("@/components/invite/headshot-utils", () => ({
  validateHeadshotFile: () => ({ ok: true }),
  squareCropToDataUrl: async () => "data:image/jpeg;base64,AAAA",
}));

const PREVIEW = {
  email: "jamie@example.com",
  role: "USER",
  roleLabel: "Technician",
  organizationName: "Acme Restoration",
  inviterName: "Pat Manager",
  expiresAt: "2099-01-01T00:00:00.000Z",
};
const BREACH =
  "This password has appeared in 9 known data breaches. Please choose a different one.";

type Reply = { status: number; body: unknown };
let acceptReply: Reply;
let checkReply: Reply;
const fetchMock = vi.fn();

function json({ status, body }: Reply) {
  return new Response(JSON.stringify(body), { status });
}

beforeEach(() => {
  search = "";
  push.mockReset();
  toastError.mockReset();
  signInMock.mockReset().mockResolvedValue({ error: null });
  acceptReply = { status: 200, body: { success: true, headshotSaved: true } };
  checkReply = { status: 200, body: { ok: true } };
  // GET preview returns the preview object itself, not a Reply wrapper.
  fetchMock.mockReset().mockImplementation(async (url: string, init?: RequestInit) => {
    if (String(url).endsWith("/check-password")) return json(checkReply);
    if (init?.method === "POST") return json(acceptReply);
    return new Response(JSON.stringify(PREVIEW), { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function completeStepOne(password = "a-long-unique-pass-1") {
  await screen.findByLabelText(/your name/i);
  fireEvent.change(screen.getByLabelText(/your name/i), { target: { value: "Jamie Tradie" } });
  fireEvent.change(screen.getByLabelText(/mobile/i), { target: { value: "0412 345 678" } });
  fireEvent.change(screen.getByLabelText(/^set a password/i), { target: { value: password } });
  fireEvent.change(screen.getByLabelText(/headshot/i), {
    target: { files: [new File([new Uint8Array([1])], "me.jpg", { type: "image/jpeg" })] },
  });
  await screen.findByAltText(/headshot preview/i);
  fireEvent.click(screen.getByRole("button", { name: /^continue →/i }));
  await screen.findByText(/almost there/i);
}

function join() {
  fireEvent.click(screen.getByLabelText(/terms of service/i));
  fireEvent.click(screen.getByLabelText(/chain-of-custody/i));
  fireEvent.click(screen.getByRole("button", { name: /join acme restoration/i }));
}

describe("invitation page: readable (RA-8962 defect 1)", () => {
  // Root cause: a hard-coded dark card (bg-slate-900/70) around shadcn fields
  // that take their text colour from the light theme (near-black), so labels
  // and typed text were near-black on near-black. The card now takes its
  // surface and text from the same brand tokens the fields use.
  it("puts the form on the brand card surface with the brand card text colour", async () => {
    const { container } = render(<InviteAcceptPage />);
    const label = await screen.findByText(/your name/i);
    const card = label.closest("[data-testid='invite-card']") as HTMLElement;
    expect(card).not.toBeNull();
    expect(card.className).toMatch(/\bbg-card\b/);
    expect(card.className).toMatch(/\btext-card-foreground\b/);
    expect(container.innerHTML).not.toMatch(/bg-slate-(800|900|950)/);
  });

  it("gives labels, inputs and the consent labels no colour that clashes with the card", async () => {
    render(<InviteAcceptPage />);
    await screen.findByLabelText(/your name/i);
    const card = screen.getByTestId("invite-card");
    // No element inside the card may pick a light-on-dark colour.
    for (const el of Array.from(card.querySelectorAll("*"))) {
      expect((el as HTMLElement).className?.toString?.() ?? "").not.toMatch(
        /\btext-(white|slate-[1-5]00|gray-[1-5]00)\b/,
      );
    }
    for (const id of ["name", "phone", "password", "headshot"]) {
      const input = card.querySelector(`#${id}`) as HTMLElement;
      expect(input).not.toBeNull();
      expect(input.className).toMatch(/\bbg-background\b|\bbg-transparent\b/);
    }
  });

  it("reads the consent labels in the card text colour", async () => {
    render(<InviteAcceptPage />);
    await completeStepOne();
    const label = screen.getByText(/chain-of-custody/i).closest("label") as HTMLElement;
    expect(label.className).toMatch(/\btext-card-foreground\b|\btext-foreground\b/);
  });
});

describe("invitation page: one pass (RA-8962 defects 2 and 3)", () => {
  it("a breached password is refused on step 1 and the user never reaches step 2", async () => {
    checkReply = {
      status: 400,
      body: { error: { code: "VALIDATION", message: BREACH, fields: { password: BREACH } } },
    };
    render(<InviteAcceptPage />);
    await screen.findByLabelText(/your name/i);
    fireEvent.change(screen.getByLabelText(/your name/i), { target: { value: "Jamie" } });
    fireEvent.change(screen.getByLabelText(/mobile/i), { target: { value: "0412345678" } });
    fireEvent.change(screen.getByLabelText(/^set a password/i), {
      target: { value: "a-long-unique-pass-1" },
    });
    fireEvent.change(screen.getByLabelText(/headshot/i), {
      target: { files: [new File([new Uint8Array([1])], "me.jpg", { type: "image/jpeg" })] },
    });
    await screen.findByAltText(/headshot preview/i);
    fireEvent.click(screen.getByRole("button", { name: /^continue →/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/known data breaches/i);
    expect(screen.queryByText(/almost there/i)).not.toBeInTheDocument();
  });

  it("a breach refusal that only the final POST catches sends the user back to the password box with their other answers kept", async () => {
    acceptReply = {
      status: 400,
      body: { error: { code: "VALIDATION", message: BREACH, fields: { password: BREACH } } },
    };
    render(<InviteAcceptPage />);
    await completeStepOne();
    join();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/known data breaches/i);
    // Back on step 1, beside the password box.
    expect(screen.getByLabelText(/^set a password/i)).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByLabelText(/your name/i)).toHaveValue("Jamie Tradie");
    expect(screen.getByAltText(/headshot preview/i)).toBeInTheDocument();
    expect(push).not.toHaveBeenCalled();
  });

  it.each([
    ["name", "Name is required", /your name/i],
    ["phone", "Enter a 10-digit Australian mobile (04…)", /mobile/i],
    ["headshot", "Please add a headshot", /headshot/i],
  ])("a refused %s sends the user back to that field", async (field, message, label) => {
    acceptReply = {
      status: 400,
      body: { error: { code: "VALIDATION", message, fields: { [field]: message } } },
    };
    render(<InviteAcceptPage />);
    await completeStepOne();
    join();
    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    expect(screen.getByLabelText(label)).toHaveAttribute("aria-invalid", "true");
  });

  it.each([
    [402, "PAYMENT_REQUIRED", "This team has no free technician seat. Ask your manager to add one."],
    [409, "CONFLICT", "An account with this email already exists. Sign in instead."],
    [410, "GONE", "This invite has expired"],
    [500, "INTERNAL", "Something went wrong on our side. Try again in a minute."],
    [503, "INTERNAL", "Invitation acceptance is temporarily unavailable"],
  ])("a %s reply shows its message on the page, not only in a toast that can vanish", async (status, code, message) => {
    acceptReply = { status, body: { error: { code, message } } };
    render(<InviteAcceptPage />);
    await completeStepOne();
    join();
    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    // Still on step 2 with the Join button usable again, so a retry is possible.
    expect(screen.getByRole("button", { name: /join acme restoration/i })).toBeEnabled();
    expect(push).not.toHaveBeenCalled();
  });

  it("shows a visible message when the accept request cannot reach the server", async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith("/check-password")) return json(checkReply);
      if (init?.method === "POST") throw new TypeError("fetch failed");
      return new Response(JSON.stringify(PREVIEW), { status: 200 });
    });
    render(<InviteAcceptPage />);
    await completeStepOne();
    join();
    expect(await screen.findByRole("alert")).toHaveTextContent(/network|reach the server/i);
  });

  it("clears the message when the user tries again and it works", async () => {
    acceptReply = { status: 500, body: { error: { code: "INTERNAL", message: "Try again." } } };
    render(<InviteAcceptPage />);
    await completeStepOne();
    join();
    await screen.findByRole("alert");
    acceptReply = { status: 200, body: { success: true, headshotSaved: true } };
    fireEvent.click(screen.getByRole("button", { name: /join acme restoration/i }));
    await waitFor(() => expect(push).toHaveBeenCalledWith("/dashboard/field"));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows a refused phone or headshot on the Google path beside its box", async () => {
    search = "step=2";
    acceptReply = {
      status: 400,
      body: { error: { code: "VALIDATION", message: "Please add a headshot", fields: { headshot: "Please add a headshot" } } },
    };
    render(<InviteAcceptPage />);
    await screen.findByTestId("google-extras");
    fireEvent.change(screen.getByLabelText(/^mobile/i), { target: { value: "0412345678" } });
    fireEvent.change(screen.getByLabelText(/headshot/i), {
      target: { files: [new File([new Uint8Array([1])], "me.jpg", { type: "image/jpeg" })] },
    });
    await screen.findByAltText(/headshot preview/i);
    join();
    expect(await screen.findByRole("alert")).toHaveTextContent(/headshot/i);
  });
});
