// @vitest-environment jsdom
/**
 * Where sign-up sends people, and when a submit is counted.
 *
 * A new owner goes to setup first: the first-report checklist links under
 * /dashboard, which the setup gate (proxy.ts) bounces to /setup until setup is
 * activated, and the sample job only exists after activation. Google and Apple
 * also serve existing customers, so they land on the dashboard; the gate still
 * sends a new owner to /setup from there.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";

const signIn = vi.fn();
const signInWithOAuth = vi.fn();

vi.mock("next-auth/react", () => ({ signIn: (...a: unknown[]) => signIn(...a) }));
vi.mock("@/lib/oauth-native", () => ({
  signInWithOAuth: (...a: unknown[]) => signInWithOAuth(...a),
}));
vi.mock("@/lib/capacitor", () => ({ isCapacitorIOS: () => false }));
vi.mock("@/components/capacitor/ShellPlatformProvider", () => ({
  useServerIosShell: () => false,
}));
vi.mock("@/components/landing/home", () => ({
  MarketingShell: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("@/lib/notify", () => ({ notifyError: vi.fn(), notifySuccess: vi.fn() }));

import SignupForm from "../signup/SignupForm";

const fetchMock = vi.fn();
let hrefSet: string[] = [];

function funnelPosts(): string[] {
  return fetchMock.mock.calls
    .filter(([url]) => String(url).includes("/api/analytics/signup-funnel"))
    .map(([, init]) => JSON.parse(String((init as RequestInit).body)).event);
}

function fillForm(password = "correct-horse-battery") {
  fireEvent.change(document.getElementById("name")!, { target: { value: "Trial Owner" } });
  fireEvent.change(document.getElementById("email")!, {
    target: { value: "trial-owner@acme.com.au" },
  });
  fireEvent.change(document.getElementById("password")!, { target: { value: password } });
}

beforeEach(() => {
  hrefSet = [];
  fetchMock.mockReset();
  fetchMock.mockImplementation(async (url: string) => {
    if (url.includes("/api/auth/register")) {
      return { ok: true, json: async () => ({ data: {} }) };
    }
    return { ok: true, json: async () => ({}) };
  });
  vi.stubGlobal("fetch", fetchMock);
  signIn.mockReset().mockResolvedValue({ ok: true });
  signInWithOAuth.mockReset().mockResolvedValue(undefined);
  Object.defineProperty(window, "location", {
    configurable: true,
    value: {
      ...window.location,
      replace: vi.fn(),
      set href(v: string) {
        hrefSet.push(v);
      },
      get href() {
        return hrefSet[hrefSet.length - 1] ?? "http://localhost/signup";
      },
    },
  });
});

afterEach(() => vi.unstubAllGlobals());

describe("sign-up redirects", () => {
  it("sends a new email owner to setup, not to the first-report checklist", async () => {
    render(<SignupForm />);
    fillForm();
    fireEvent.click(document.getElementById("terms")!);
    fireEvent.click(screen.getByRole("button", { name: /create account/i }));
    await waitFor(() => expect(hrefSet).toContain("/setup?welcome=1"));
    expect(hrefSet).not.toContain("/onboarding/first-report");
  });

  it("sends Google sign-in to the dashboard, so an existing customer is not told it is step 1 of a trial", async () => {
    render(<SignupForm />);
    fireEvent.click(screen.getByRole("button", { name: /continue with google/i }));
    await waitFor(() => expect(signInWithOAuth).toHaveBeenCalled());
    expect(signInWithOAuth).toHaveBeenCalledWith("google", { callbackUrl: "/dashboard?welcome=1" });
  });
});

describe("submit counting", () => {
  it("does not count a submit the form refuses for an unticked terms box", async () => {
    render(<SignupForm />);
    fillForm();
    fireEvent.click(screen.getByRole("button", { name: /create account/i }));
    await waitFor(() => expect(document.activeElement?.id).toBe("terms"));
    expect(funnelPosts()).not.toContain("signup_submitted");
  });

  it("does not count a submit refused for a short password", async () => {
    render(<SignupForm />);
    fillForm("short");
    fireEvent.click(document.getElementById("terms")!);
    fireEvent.click(screen.getByRole("button", { name: /create account/i }));
    await waitFor(() => expect(screen.getAllByText(/at least 12 characters/i).length).toBeGreaterThan(0));
    expect(funnelPosts()).not.toContain("signup_submitted");
  });

  it("counts a submit that passes the form's own checks once", async () => {
    render(<SignupForm />);
    fillForm();
    fireEvent.click(document.getElementById("terms")!);
    fireEvent.click(screen.getByRole("button", { name: /create account/i }));
    await waitFor(() => expect(hrefSet.length).toBeGreaterThan(0));
    expect(funnelPosts().filter((e) => e === "signup_submitted")).toHaveLength(1);
  });
});
