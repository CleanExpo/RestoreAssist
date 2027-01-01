// @vitest-environment jsdom
import { renderToString } from "react-dom/server";
import { MarketingChoicePanel } from "@/components/landing/home/MarketingChoicePanel";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ReportCheckPage from "../report-check/page";
import HomePage from "@/components/landing/HomePage";
import ClaimFolioPage from "../landing/claim-folio/page";
import SignupForm from "../signup/SignupForm";
import { setMarketing, signupAttribution } from "@/lib/analytics/attribution";

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: vi.fn() }) }));
vi.mock("next-auth/react", () => ({ signIn: vi.fn() }));
vi.mock("@/lib/oauth-native", () => ({ signInWithOAuth: vi.fn() }));
vi.mock("@/components/capacitor/ShellPlatformProvider", () => ({
  useServerIosShell: () => false,
}));
vi.mock("@/app/fonts/landing", () => ({
  outfit: { variable: "" },
  jakarta: { variable: "", className: "" },
}));
vi.mock("@/components/landing/home/LandingNav", () => ({ LandingNav: () => null }));
vi.mock("@/components/landing/home/LandingFooter", () => ({ LandingFooter: () => null }));
vi.mock("@/components/landing/home", async () => ({
  ...await import("@/components/landing/home/MarketingShell"),
  LandingNav: () => null,
  LandingFooter: () => null,
}));
vi.mock("@/components/landing/concepts/claim-folio/ClaimFolioLanding", () => ({
  ClaimFolioLanding: () => <h1>Homepage</h1>,
}));

function reset() {
  for (const name of ["ra_marketing", "ra_ft"]) {
    document.cookie = name + "=; Max-Age=0; Path=/";
  }
  history.replaceState(null, "", "/");
}
beforeEach(reset);
afterEach(() => {
  cleanup();
  reset();
  vi.restoreAllMocks();
});

function readAtSignup() {
  return signupAttribution(new Headers({ cookie: document.cookie }));
}

async function visit(path: "/" | "/report-check" | "/signup", campaign: string) {
  cleanup();
  history.replaceState(null, "", path + "?utm_source=" + campaign);
  const Page = path === "/" ? HomePage : path === "/report-check" ? ReportCheckPage : SignupForm;
  render(<Page />);
  const panel = within(await screen.findByRole("region", { name: "Marketing cookies" }));
  if (path === "/signup") expect(document.querySelector("form")).toBeTruthy();
  else if (path === "/") expect(screen.getByText("Homepage")).toBeTruthy();
  else expect(screen.getAllByRole("radio").length).toBeGreaterThan(0);
  return panel;
}

describe("RestoreAssist marketing choice on public routes", () => {
  for (const path of ["/", "/report-check", "/signup"] as const) {
    it("leaves " + path + " usable without a marketing choice", async () => {
      const panel = await visit(path, "unconsented");
      expect(document.cookie).not.toContain("ra_ft=");
      expect(document.cookie).not.toContain("ra_marketing=");
      fireEvent.click(panel.getByRole("button", { name: "Decline" }));
      expect(panel.getByRole("status").textContent).toContain("declined");
      await visit("/signup", "later");
      expect(document.cookie).not.toContain("ra_ft=");
      expect(readAtSignup()).toBeNull();
    });

    it("withdraws on the other route after opt-in on " + path, async () => {
      const first = await visit(path, "first");
      fireEvent.click(first.getByRole("button", { name: "Allow marketing cookies" }));
      expect(readAtSignup()).toMatchObject({ source: "first", landing: path });
      const next = await visit(path === "/signup" ? "/report-check" : "/signup", "other");
      const withdraw = await next.findByRole("button", { name: "Withdraw consent" });
      expect(readAtSignup()?.source).toBe("first");
      fireEvent.click(withdraw);
      await visit(path, "reload");
      expect(document.cookie).not.toContain("ra_ft=");
      expect(readAtSignup()).toBeNull();
    });
  }

  it.each(["/report-check", "/signup"] as const)(
    "prevents an ignored refusal before hydration on %s", async (path) => {
      expect(setMarketing(document, new URL("/?utm_source=prior", location.origin), "allow")).toBe("allow");
      history.replaceState(null, "", path);
      const container = document.createElement("div");
      container.innerHTML = renderToString(<MarketingChoicePanel />);
      const panel = within(container);
      const buttons = panel.getAllByRole("button") as HTMLButtonElement[];
      expect(buttons).toHaveLength(2);
      expect(buttons.every((button) => button.disabled)).toBe(true);
      document.body.appendChild(container);
      render(<MarketingChoicePanel />, { container, hydrate: true });
      const withdraw = await panel.findByRole("button", { name: "Withdraw consent" });
      expect((withdraw as HTMLButtonElement).disabled).toBe(false);
      fireEvent.click(withdraw);
      await visit("/signup", "later");
      expect(readAtSignup()).toBeNull();
    },
  );

  it.each(["", "v1.broken"])("warns after remount with an incomplete opt-in (%s)", async (touch) => {
    document.cookie = "ra_marketing=allow-v1; Path=/";
    if (touch) document.cookie = "ra_ft=" + touch + "; Path=/";
    for (const path of ["/signup", "/report-check"] as const) {
      const panel = await visit(path, "later");
      expect(panel.getByRole("status").textContent).toContain("Clear site cookies");
      expect(panel.getByRole("button", { name: "Withdraw consent" })).toBeTruthy();
      expect(readAtSignup()).toBeNull();
    }
  });

  it("retains an ambiguous withdrawal warning until the cookies are cleared", async () => {
    const panel = await visit("/signup", "first");
    fireEvent.click(panel.getByRole("button", { name: "Allow marketing cookies" }));
    const original = document.cookie;
    const read = vi.spyOn(document, "cookie", "get").mockReturnValue(original + "; ra_marketing=decline-v1");
    try {
      fireEvent.click(panel.getByRole("button", { name: "Withdraw consent" }));
      fireEvent(window, new Event("focus"));
      expect(panel.getByRole("status").textContent).toContain("couldn’t confirm");
      read.mockReturnValue("");
      fireEvent(window, new Event("focus"));
      expect(panel.getByRole("status").textContent).toBe("Marketing cookies are off.");
    } finally {
      read.mockRestore();
    }
  });

  it("offers one consent panel on the retained home alias", async () => {
    history.replaceState(null, "", "/landing/claim-folio?utm_source=alias");
    render(<ClaimFolioPage />);
    const panel = within(await screen.findByRole("region", { name: "Marketing cookies" }));
    fireEvent.click(panel.getByRole("button", { name: "Allow marketing cookies" }));
    expect(readAtSignup()?.source).toBe("alias");
    fireEvent.click(panel.getByRole("button", { name: "Withdraw consent" }));
    expect(readAtSignup()).toBeNull();
  });

  it.each(["/signup", "/report-check"] as const)(
    "clears a warning inferred in %s after another tab completes consent",
    async (path) => {
      document.cookie = "ra_marketing=allow-v1; Path=/";
      const panel = await visit(path, "first");
      expect(panel.getByRole("status").textContent).toContain("Clear site cookies");
      expect(readAtSignup()).toBeNull();
      expect(setMarketing(document, new URL("/signup?utm_source=repaired", location.origin), "allow")).toBe("allow");
      fireEvent(window, new Event("focus"));
      expect(panel.getByRole("status").textContent).toBe("Marketing cookies are on.");
      expect(readAtSignup()?.source).toBe("repaired");
    },
  );

  it("explains a blocked opt-in without confirming it", async () => {
    const panel = await visit("/report-check", "first");
    const blocked = vi.spyOn(document, "cookie", "set").mockImplementation(() => {});
    try {
      fireEvent.click(panel.getByRole("button", { name: "Allow marketing cookies" }));
      expect(panel.getByRole("status").textContent).toContain("couldn’t confirm your opt-in");
      expect(readAtSignup()).toBeNull();
    } finally {
      blocked.mockRestore();
    }
  });

  it("displays refusal when it supersedes a failed opt-in in another tab", async () => {
    const panel = await visit("/report-check", "first");
    const blocked = vi.spyOn(document, "cookie", "set").mockImplementation(() => {});
    try {
      fireEvent.click(panel.getByRole("button", { name: "Allow marketing cookies" }));
      expect(panel.getByRole("status").textContent).toContain("couldn’t confirm your opt-in");
    } finally {
      blocked.mockRestore();
    }
    expect(setMarketing(document, new URL("/signup", location.origin), "decline")).toBe("decline");
    fireEvent(window, new Event("focus"));
    expect(panel.getByRole("status").textContent).toContain("You declined");
    expect(readAtSignup()).toBeNull();
  });

  it.each([
    "allow-v1; ra_marketing=decline-v1",
    "decline-v1; ra_marketing=allow-v1",
    "decline-v1; ra_ft=v1.surviving",
  ])(
    "warns after a reload with conflicting choices in the order %s",
    async (choices) => {
      const read = vi.spyOn(document, "cookie", "get").mockReturnValue("ra_marketing=" + choices);
      try {
        const first = await visit("/signup", "first");
        expect(first.getByRole("status").textContent).toContain("couldn’t confirm");
        const reloaded = await visit("/report-check", "later");
        expect(reloaded.getByRole("status").textContent).toContain("couldn’t confirm");
        read.mockReturnValue("");
        const cleared = await visit("/signup", "cleared");
        expect(cleared.getByRole("status").textContent).toBe("Marketing cookies are off.");
      } finally {
        read.mockRestore();
      }
    },
  );

  it.each(["/signup", "/report-check"] as const)(
    "clears a failed opt-in on %s only after another tab saves a valid touch",
    async (path) => {
      const panel = await visit(path, "first");
      const blocked = vi.spyOn(document, "cookie", "set").mockImplementation(() => {});
      try {
        fireEvent.click(panel.getByRole("button", { name: "Allow marketing cookies" }));
      } finally {
        blocked.mockRestore();
      }
      document.cookie = "ra_marketing=allow-v1; Path=/";
      fireEvent(window, new Event("focus"));
      expect(panel.getByRole("status").textContent).toContain("couldn’t confirm your opt-in");
      expect(readAtSignup()).toBeNull();
      expect(setMarketing(document, new URL("/signup?utm_source=other", location.origin), "allow")).toBe("allow");
      fireEvent(window, new Event("focus"));
      expect(panel.getByRole("status").textContent).toBe("Marketing cookies are on.");
      expect(readAtSignup()?.source).toBe("other");
    },
  );

  it("does not hide a failed withdrawal when both cookies remain", async () => {
    const panel = await visit("/signup", "first");
    fireEvent.click(panel.getByRole("button", { name: "Allow marketing cookies" }));
    const blocked = vi.spyOn(document, "cookie", "set").mockImplementation(() => {});
    try {
      fireEvent.click(panel.getByRole("button", { name: "Withdraw consent" }));
      fireEvent(window, new Event("pageshow"));
      expect(panel.getByRole("status").textContent).toContain("Clear site cookies");
    } finally {
      blocked.mockRestore();
    }
  });

  it("refreshes a withdrawal made in another tab without collecting again", async () => {
    const panel = await visit("/report-check", "first");
    fireEvent.click(panel.getByRole("button", { name: "Allow marketing cookies" }));
    expect(readAtSignup()?.source).toBe("first");
    document.cookie = "ra_marketing=decline-v1; Path=/";
    expect(readAtSignup()).toBeNull();
    fireEvent(window, new Event("focus"));
    expect(await panel.findByRole("button", { name: "Decline" })).toBeTruthy();
    expect(document.cookie).not.toContain("ra_ft=");
  });
});
