// @vitest-environment jsdom
import { Profiler } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MARGOT_WELCOME } from "@/lib/margot-surface";
import { PublicAssistantOrb } from "../PublicAssistantOrb";

const route = vi.hoisted(() => ({ pathname: "/" }));
vi.mock("next/navigation", () => ({ usePathname: () => route.pathname }));
vi.mock("next/image", () => ({ default: () => null }));

function advance(ms: number) {
  act(() => { vi.advanceTimersByTime(ms); });
}

describe("RA-9288 report check with a desktop pointer", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    route.pathname = "/";
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each(["/report-check", "/report-check/"])("keeps guidance clear and chat available on %s", (path) => {
    route.pathname = path;
    render(<PublicAssistantOrb />);
    advance(700);
    advance(1000);
    expect(screen.queryByText(MARGOT_WELCOME)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open Margot" }));
    expect(screen.getByRole("dialog")).toBeVisible();
    expect(screen.getByText(MARGOT_WELCOME)).toBeInTheDocument();
  });

  it("hides the visible greeting on the very first report-check commit", () => {
    route.pathname = "/terms";
    const visible: boolean[] = [];
    const tree = () => (
      <Profiler id="navigation" onRender={() => {
        if (route.pathname === "/report-check") visible.push(!!screen.queryByText(MARGOT_WELCOME));
      }}>
        <PublicAssistantOrb />
      </Profiler>
    );
    const view = render(tree());
    advance(700);
    advance(1000);
    expect(screen.getByText(MARGOT_WELCOME)).toBeInTheDocument();
    route.pathname = "/report-check";
    view.rerender(tree());
    expect(visible.length).toBeGreaterThan(0);
    expect(visible).not.toContain(true);
  });

  it.each([false, true])("clears a pending or visible greeting on navigation (visible %s)", (visible) => {
    route.pathname = "/report-checklist";
    const view = render(<PublicAssistantOrb />);
    advance(700);
    if (visible) {
      advance(1000);
      expect(screen.getByText(MARGOT_WELCOME)).toBeInTheDocument();
    }
    route.pathname = "/report-check";
    view.rerender(<PublicAssistantOrb />);
    expect(screen.queryByText(MARGOT_WELCOME)).toBeNull();
    advance(1000);
    expect(screen.queryByText(MARGOT_WELCOME)).toBeNull();
    route.pathname = "/";
    view.rerender(<PublicAssistantOrb />);
    expect(screen.queryByText(MARGOT_WELCOME)).toBeNull();
    advance(1000);
    expect(screen.getByText(MARGOT_WELCOME)).toBeInTheDocument();
  });
});
