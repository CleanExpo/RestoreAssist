// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import ReportCheckPage from "../report-check/page";
import manifest from "@/media.manifest.json";

const replace = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", () => ({ useRouter: () => ({ replace }) }));
vi.mock("@/components/landing/home/MarketingShell", () => ({
  MarketingShell: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));

afterEach(() => {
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

  it("keeps the check available in a browser and uses the approved CARSI release destination", () => {
    render(<ReportCheckPage />);
    expect(replace).not.toHaveBeenCalled();
    screen.getAllByRole("radio", { name: "Need help" }).forEach((radio) => fireEvent.click(radio));
    const link = screen.getByRole("link", { name: /CARSI/ }) as HTMLAnchorElement;
    expect(new URL(link.href).pathname).toBe("/pathway");
  });

  it("registers the primary image and falls back when the entry is unavailable", async () => {
    const primary = "/landing/hero-flooded-home.avif";
    expect(manifest.entries.map(entry => entry.src), primary).toContain(primary);
    vi.resetModules();
    vi.doMock("@/media.manifest.json", () => ({
      default: { entries: manifest.entries.filter(entry => entry.src !== primary) },
    }));
    try {
      const { default: WithoutPrimary } = await import("../report-check/page");
      render(<WithoutPrimary />);
      expect(screen.getByRole("heading", { name: /one visit/i })).toBeTruthy();
      expect(screen.getByRole("img").getAttribute("alt")).toContain("driveway");
    } finally {
      vi.doUnmock("@/media.manifest.json");
    }
  });
});
