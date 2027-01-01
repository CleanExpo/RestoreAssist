// @vitest-environment jsdom
/**
 * RA-9030: what a new trial owner reads and can do on the sign-up form.
 * Lives here, not in app/signup/__tests__, because the runner does not
 * collect that folder.
 */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next-auth/react", () => ({ signIn: vi.fn() }));
vi.mock("@/lib/oauth-native", () => ({ signInWithOAuth: vi.fn() }));
vi.mock("@/lib/capacitor", () => ({ isCapacitorIOS: () => false }));
vi.mock("@/components/capacitor/ShellPlatformProvider", () => ({
  useServerIosShell: () => false,
}));
vi.mock("@/lib/notify", () => ({ notifyError: vi.fn(), notifySuccess: vi.fn() }));
vi.mock("@/components/landing/home", () => ({
  MarketingShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

import SignupForm from "@/app/signup/SignupForm";

const TERMS_LINE = "Tick to accept the Terms of Service and Privacy Policy.";
const fetchMock = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function passwordBox(): HTMLInputElement {
  return screen.getByLabelText("Password", { selector: "input" });
}

describe("sign-up password hint", () => {
  it("is tied to the password box and counts up to the 12-character minimum", () => {
    render(<SignupForm />);
    const box = passwordBox();
    const hint = document.getElementById(box.getAttribute("aria-describedby") ?? "");
    expect(hint?.textContent).toContain(
      "At least 12 characters. A short sentence works well.",
    );
    expect(hint?.textContent).toContain("0 of 12 characters");

    fireEvent.change(box, { target: { value: "elevenchars" } });
    expect(hint?.textContent).toContain("11 of 12 characters");

    fireEvent.change(box, { target: { value: "twelve chars" } });
    expect(hint?.textContent).toContain("12 characters — minimum met");
  });
});

describe("sign-up setup steps", () => {
  it("offers the business profile and pricing steps without an upgrade", () => {
    render(<SignupForm />);
    fireEvent.click(screen.getByRole("button", { name: /what you'll need after signup/i }));
    expect(
      screen.getByText(
        "Add your business details to personalise your reports. Takes about 3 minutes.",
      ),
    ).toBeTruthy();
    expect(
      screen.getByText("Set your company's rates for accurate cost estimates."),
    ).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/available after upgrade|personalize/i);
  });
});

describe("sign-up terms box", () => {
  it("keeps Create Account enabled and explains the box once, on submit", () => {
    render(<SignupForm />);
    const submit = screen.getByRole("button", { name: /create account/i });
    expect((submit as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByText(TERMS_LINE)).toBeNull();
    expect(document.body.textContent).not.toMatch(/tick the box above/i);

    fireEvent.submit(submit.closest("form")!);

    expect(screen.getAllByText(TERMS_LINE)).toHaveLength(1);
    const terms = screen.getByRole("checkbox");
    expect(document.activeElement).toBe(terms);
    expect(fetchMock.mock.calls.map(([url]) => url)).not.toContain("/api/auth/register");

    fireEvent.click(terms);
    expect(screen.queryByText(TERMS_LINE)).toBeNull();
  });
});
