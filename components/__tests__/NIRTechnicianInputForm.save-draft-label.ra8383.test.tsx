// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";

import { findUnpairedDarkClasses } from "@/lib/theme/dark-only-classes";

// RA-8383: Light is the default theme, and the Save Draft button was styled for
// dark only (white text, no fill), so its label could not be seen. The shared
// scanner does not judge a plain `text-white`, so the label colour is asserted
// here for each theme.

vi.mock("next-auth/react", () => ({ useSession: () => ({ data: { user: { id: "synthetic-owner" } } }) }));
vi.mock("react-hot-toast", () => ({
  default: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn(), loading: vi.fn(), dismiss: vi.fn() }),
}));
vi.mock("@/components/inspection/MoistureMappingCanvas", () => ({ default: () => null }));
vi.mock("@/components/inspection/ClassificationSuggestion", () => ({ default: () => null }));
vi.mock("@/components/inspection/NIRClaimAssessmentPanel", () => ({ default: () => null }));
vi.mock("@/components/inspection/MakeSafeChecklist", () => ({ MakeSafeChecklist: () => null }));
vi.mock("@/components/inspection/ClaimTypePicker", () => ({ default: () => null }));

import NIRTechnicianInputForm from "@/components/NIRTechnicianInputForm";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

const NEUTRAL = "(?:slate|gray|zinc|neutral|stone)";
/** A `text-*` class that sets a colour, not a size or alignment. */
const TEXT_COLOUR = new RegExp(`^text-(?:white|black|brand-[a-z-]+|${NEUTRAL}-\\d+)(?:/\\d+)?$`);
const DARK_INK = new RegExp(`^text-(?:black|brand-navy|${NEUTRAL}-(?:700|800|900|950))$`);
const PALE_INK = new RegExp(`^dark:text-(?:white|${NEUTRAL}-(?:50|100|200))$`);

async function saveDraftClasses() {
  vi.stubGlobal("fetch", vi.fn(async () => ({
    ok: true,
    status: 200,
    json: async () => ({ hasUnlimited: true, creditsRemaining: 0 }),
  })));
  await act(async () => { render(<NIRTechnicianInputForm />); });
  return screen.getByRole("button", { name: "Save Draft" }).className.split(/\s+/);
}

describe("NIRTechnicianInputForm Save Draft label is readable in both themes (RA-8383)", () => {
  it("has dark text in the light theme", async () => {
    const light = (await saveDraftClasses()).filter((c) => TEXT_COLOUR.test(c));
    expect(light).toHaveLength(1);
    expect(light[0]).toMatch(DARK_INK);
  });

  it("has pale text in the dark theme", async () => {
    expect((await saveDraftClasses()).filter((c) => PALE_INK.test(c))).toHaveLength(1);
  });

  it("carries no dark-only border or hover fill into the light theme", async () => {
    const classes = (await saveDraftClasses()).join(" ");
    expect(findUnpairedDarkClasses(`"${classes}"`)).toEqual([]);
  });
});
