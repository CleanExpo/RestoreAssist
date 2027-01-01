// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { __setCapacitorForTesting, isCapacitorIOS, isCapacitorAndroid } from "@/lib/capacitor";
import { BiometricLockScreen } from "@/components/capacitor/BiometricLockScreen";
import { CapacitorProvider } from "@/components/providers/CapacitorProvider";
import { PwaInstallPrompt } from "@/components/pwa-install-prompt";
import { PublicAssistantOrb } from "@/components/avatar/PublicAssistantOrb";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import ReportCheckPage from "../report-check/page";
import manifest from "@/media.manifest.json";

const replace = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ usePathname: () => location.pathname, useRouter: () => ({ replace }) }));
vi.mock("@/components/landing/home/MarketingShell", () => ({
  MarketingShell: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));

const auth = vi.hoisted(() => ({ status: "unauthenticated" }));
vi.mock("next-auth/react", () => ({ useSession: () => ({ status: auth.status }) }));
vi.mock("@/components/avatar/AvatarOrb", () => ({ AvatarOrb: () => null }));

afterEach(() => {
  auth.status = "unauthenticated";
  __setCapacitorForTesting(null);
  history.replaceState(null, "", "/");
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("Report check entry", () => {
  it("redirects a same-document navigation from terms in an older iOS shell", () => {
    vi.stubGlobal("Capacitor", { getPlatform: () => "ios" });
    history.replaceState(null, "", "/terms");
    const { rerender } = render(<div>Terms</div>);
    history.pushState(null, "", "/report-check?utm_source=facebook");
    rerender(<ReportCheckPage />);
    expect(screen.queryByRole("main")).toBeNull();
    expect(replace).toHaveBeenCalledWith("/login");
  });

  it.each([
    ["RestoreAssistIOSShell", true],
    ["Mozilla/5.0 (iPhone) Capacitor iOS", true],
    ["Mozilla/5.0 (iPhone) Safari/604.1", false],
  ] as const)("handles an unavailable bridge on entry with %s", (agent, shell) => {
    vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue(agent);
    vi.stubGlobal("Capacitor", { getPlatform: () => { throw new Error("bridge unavailable"); } });
    history.replaceState(null, "", "/terms");
    const { rerender } = render(<div>Terms</div>);
    history.pushState(null, "", "/report-check?utm_source=facebook");
    rerender(<ReportCheckPage />);
    if (shell) {
      expect(screen.queryByRole("main")).toBeNull();
      expect(replace).toHaveBeenCalledWith("/login");
    } else {
      expect(screen.getByRole("main")).toBeTruthy();
      expect(replace).not.toHaveBeenCalled();
    }
  });

  it("compares the manager’s equipment total with the dated log without assuming a charge", () => {
    render(<ReportCheckPage />);
    const log = screen.getByRole("region", { name: "Can you account for every equipment day?" });
    const entries = Array.from(log.querySelectorAll("dt"), (time) => [
      time.textContent,
      time.nextElementSibling?.textContent,
    ]);
    expect(entries).toEqual([
      ["10 May, 10 am", "Jo placed air mover A1 beside the sink."],
      ["12 May, 10 am", "Jo collected A1 from the kitchen."],
    ]);
    expect(Array.from(log.querySelectorAll("p"), (line) => line.textContent?.replace(/\s+/g, " ").trim())).toEqual([
      "Same fictional job · Equipment log",
      "The draft lists 72 hours for one air mover in the kitchen. What does the job log show?",
      "That’s 48 hours on site. Leave the extra 24 hours out of the report unless you can verify them. " +
        "The log alone can’t tell you how long the machine ran or what to charge.",
    ]);
  });

  it("keeps the check available in a browser and uses the approved CARSI release destination", () => {
    render(<ReportCheckPage />);
    expect(replace).not.toHaveBeenCalled();
    screen.getAllByRole("radio", { name: "Need help" }).forEach((radio) => fireEvent.click(radio));
    const link = screen.getByRole("link", { name: /CARSI/ }) as HTMLAnchorElement;
    expect(new URL(link.href).pathname).toBe("/pathway");
  });

  const primary = "/landing/hero-flooded-home.avif";
  const fallback = "/landing/field-capture.avif";

  it("uses the approved primary hero image in the normal render", () => {
    const image = manifest.entries.find(entry => entry.src === primary);
    expect(image?.kind).toBe("image");
    expect(["client", "stock", "generated", "blender"]).toContain(image?.source);
    render(<ReportCheckPage />);
    expect(decodeURIComponent(screen.getByRole("img").getAttribute("src") ?? "")).toContain(primary);
  });

  it.each([false, true])("keeps the report usable when the hero is missing (fallback absent: %s)", async (noFallback) => {
    vi.resetModules();
    vi.doMock("@/media.manifest.json", () => ({
      default: { entries: manifest.entries.filter(entry => entry.src !== primary &&
        (!noFallback || entry.src !== fallback)) },
    }));
    try {
      const { default: WithoutPrimary } = await import("../report-check/page");
      render(<WithoutPrimary />);
      expect(screen.getByRole("heading", { name: /one visit/i })).toBeTruthy();
      if (noFallback) {
        expect(screen.queryByRole("img")).toBeNull();
      } else {
        expect(decodeURIComponent(screen.getByRole("img").getAttribute("src") ?? "")).toContain(fallback);
      }
    } finally {
      vi.doUnmock("@/media.manifest.json");
    }
  });
});

describe("public report check under the shared root", () => {
  function root(page: ReactNode = <ReportCheckPage />) {
    return (
      <>
        <CapacitorProvider>{page}</CapacitorProvider>
        <PwaInstallPrompt />
        <PublicAssistantOrb />
      </>
    );
  }

  function unavailable(): never {
    throw new DOMException("storage or bridge denied", "SecurityError");
  }

  beforeEach(() => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue("iPhone Safari");
    sessionStorage.removeItem("ra-pwa-install-dismissed");
  });

  it("rechecks an unreadable biometric preference when the session becomes authenticated", () => {
    vi.spyOn(window, "localStorage", "get").mockImplementation(unavailable);
    const { rerender } = render(<BiometricLockScreen />);
    auth.status = "authenticated";
    expect(() => rerender(<BiometricLockScreen />)).toThrow("storage or bridge denied");
  });

  it.each(["local", "session", "both"])("keeps three groups usable without %s storage", (denied) => {
    if (denied !== "session") vi.spyOn(window, "localStorage", "get").mockImplementation(unavailable);
    if (denied !== "local") vi.spyOn(window, "sessionStorage", "get").mockImplementation(unavailable);
    render(root());
    expect(document.querySelectorAll("#check fieldset:enabled")).toHaveLength(3);
    if (denied !== "local") {
      fireEvent(window, new Event("beforeinstallprompt"));
      expect(screen.queryByRole("dialog")).toBeNull();
    }
  });

  it.each([true, false])("keeps the prompt dismissed across repeat events (read-only %s)", (blocked) => {
    render(root());
    fireEvent(window, new Event("beforeinstallprompt"));
    if (blocked) vi.spyOn(Storage.prototype, "setItem").mockImplementation(unavailable);
    fireEvent.click(screen.getByLabelText("Dismiss install prompt"));
    fireEvent(window, new Event("beforeinstallprompt"));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each(["ios", "android", "web"])("uses the replacement %s bridge after a cached read fails", (platform) => {
    const stale = { getPlatform: unavailable };
    __setCapacitorForTesting(stale as unknown as typeof import("@capacitor/core").Capacitor);
    vi.stubGlobal("Capacitor", { getPlatform: () => platform });
    expect(isCapacitorIOS()).toBe(platform === "ios");
    expect(isCapacitorAndroid()).toBe(platform === "android");
    vi.stubGlobal("Capacitor", stale);
    expect(isCapacitorIOS() || isCapacitorAndroid()).toBe(false);
  });

  it("can dismiss the install prompt when storage becomes read-only", () => {
    render(root());
    fireEvent(window, new Event("beforeinstallprompt"));
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(unavailable);
    fireEvent.click(screen.getByLabelText("Dismiss install prompt"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.querySelectorAll("#check fieldset:enabled")).toHaveLength(3);
  });

  it.each([
    { getPlatform: unavailable },
    { isNativePlatform: () => true, getPlatform: unavailable },
    { isNativePlatform: unavailable },
  ])("handles incomplete injected bridge %#", (bridge) => {
    vi.stubGlobal("Capacitor", bridge);
    render(root());
    expect(document.querySelectorAll("#check fieldset:enabled")).toHaveLength(3);
    expect(replace).not.toHaveBeenCalled();
  });

  it.each([
    ["RestoreAssistIOSShell", true],
    ["iPhone Capacitor iOS", true],
    ["iPhone Safari", false],
  ] as const)("survives a cached bridge failure on navigation in %s", (agent, shell) => {
    vi.spyOn(window.navigator, "userAgent", "get").mockReturnValue(agent);
    const cached = { getPlatform: vi.fn(unavailable), isNativePlatform: () => false };
    __setCapacitorForTesting(cached as unknown as typeof import("@capacitor/core").Capacitor);
    vi.stubGlobal("Capacitor", cached);
    history.replaceState(null, "", "/terms");
    const { rerender } = render(root(<div>Terms</div>));
    history.pushState(null, "", "/report-check");
    rerender(root());
    expect(cached.getPlatform).toHaveBeenCalled();
    expect(document.querySelectorAll("#check fieldset:enabled")).toHaveLength(shell ? 0 : 3);
    if (shell) expect(replace).toHaveBeenCalledWith("/login");
    else expect(replace).not.toHaveBeenCalled();
  });
});
