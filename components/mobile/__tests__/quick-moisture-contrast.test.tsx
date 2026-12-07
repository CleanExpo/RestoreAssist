// @vitest-environment jsdom
/**
 * RA-8964: the moisture keypad, reading display and chips were white text on a
 * near-white panel in the light theme. Every piece of visible text in the quick
 * moisture entry must reach WCAG AA (4.5:1) in BOTH themes, in every status.
 */
import "@testing-library/jest-dom/vitest";
import { describe, expect, it, vi } from "vitest";
import { fireEvent, render } from "@testing-library/react";
import { QuickMoistureEntry } from "../QuickMoistureEntry";
import { readingFor, type Theme } from "@/lib/a11y/class-contrast";

vi.mock("@/lib/nir-sync-queue", () => ({ queueWrite: vi.fn() }));

const AA = 4.5;

function failures(container: HTMLElement, theme: Theme): string[] {
  const out: string[] = [];
  const all = container.querySelectorAll<HTMLElement>("*");
  for (const el of all) {
    const ownText = [...el.childNodes]
      .filter((n) => n.nodeType === Node.TEXT_NODE)
      .map((n) => n.textContent?.trim() ?? "")
      .join("");
    if (!ownText) continue;
    const chain: string[] = [];
    for (let n: HTMLElement | null = el; n; n = n.parentElement) {
      chain.push(n.getAttribute("class") ?? "");
    }
    const r = readingFor(chain, theme);
    if (r.unresolved) {
      out.push(`${theme} "${ownText}": unresolved class ${r.unresolved}`);
    } else if (r.ratio < AA) {
      out.push(`${theme} "${ownText}": ${r.ratio.toFixed(2)}:1 (${chain[0]})`);
    }
  }
  return out;
}

function press(container: HTMLElement, label: string) {
  const btn = [...container.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === label,
  );
  if (!btn) throw new Error(`no button ${label}`);
  fireEvent.click(btn);
}

describe("QuickMoistureEntry contrast (RA-8964)", () => {
  const themes: Theme[] = ["light", "dark"];

  for (const theme of themes) {
    it(`empty pad reads at AA in the ${theme} theme`, () => {
      const { container } = render(<QuickMoistureEntry inspectionId="i1" />);
      expect(failures(container, theme)).toEqual([]);
    });

    // One value per status band for plasterboard: dry, drying, wet.
    for (const keys of [["1"], ["1", "5"], ["6", "0"]]) {
      it(`reading ${keys.join("")} with a location reads at AA in the ${theme} theme`, () => {
        const { container } = render(<QuickMoistureEntry inspectionId="i1" />);
        for (const k of keys) press(container, k);
        press(container, "Ceiling");
        press(container, "Baseline ref");
        expect(failures(container, theme)).toEqual([]);
      });
    }
  }

  it("positive control: the resolver rejects white text on the light panel", () => {
    const r = readingFor(["text-white", "bg-white/5"], "light");
    expect(r.ratio).toBeLessThan(AA);
  });
});
