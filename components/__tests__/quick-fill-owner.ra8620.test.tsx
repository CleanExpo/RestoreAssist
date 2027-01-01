// @vitest-environment jsdom
/**
 * RA-8620: sample answers must never reach a real report by one unlabelled click.
 *
 * The Tier 1, 2 and 3 steps each held a "Quick Fill" button that replaced the
 * technician's answers with invented claim facts ("Hazards: None identified",
 * made-up moisture readings, an invented affected area), with no warning first.
 *
 * Sample fill now has two owners only, and both open a chooser that says the
 * data is sample data before anything changes. The first half of this file
 * renders the three steps. The second half fails when any other component
 * brings back its own sample fill, whether as a named handler or inline.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import Tier1Questions from "../Tier1Questions";
import Tier2Questions from "../Tier2Questions";
import Tier3Questions from "../Tier3Questions";

const COMPONENTS_DIR = path.resolve(__dirname, "..");

const CHOOSER_OWNERS = new Set([
  "InitialDataEntryForm.tsx",
  "NIRTechnicianInputForm.tsx",
]);

const SAMPLE_FILL_SIGNS: RegExp[] = [
  /\b(?:const|function)\s+(?:handle|populate|fill)\w*(?:QuickFill|SampleFill|TestData)\w*/,
  /filled with (?:test|sample) data/i,
  /Quick Fill Tier/i,
];

const looksLikeSampleFill = (source: string) =>
  SAMPLE_FILL_SIGNS.some((sign) => sign.test(source));

function componentFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    if (entry === "__tests__") return [];
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) return componentFiles(full);
    return /\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry) ? [full] : [];
  });
}

describe("RA-8620: the question steps offer no sample fill", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({}), { status: 200 })),
    );
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it.each([
    ["Tier 1", Tier1Questions, /TIER 1/],
    ["Tier 2", Tier2Questions, /TIER 2/],
    ["Tier 3", Tier3Questions, /TIER 3/],
  ])("%s renders with no Quick Fill button", async (_name, Step, heading) => {
    const Component = Step as React.ComponentType<Record<string, unknown>>;
    render(<Component reportId="r1" onComplete={vi.fn()} onSkip={vi.fn()} />);
    expect((await screen.findAllByText(heading)).length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: /quick fill/i })).toBeNull();
  });
});

describe("RA-8620: sample fill has no other owner", () => {
  it("recognises a named handler and an inline one", () => {
    expect(looksLikeSampleFill("const handleQuickFill = () => {}")).toBe(true);
    expect(
      looksLikeSampleFill('toast.success("Answers filled with test data")'),
    ).toBe(true);
    expect(looksLikeSampleFill("const handleSave = () => {}")).toBe(false);
  });

  it("finds it only in the two forms that ask first", () => {
    const files = componentFiles(COMPONENTS_DIR);
    expect(files.length).toBeGreaterThan(100);
    const found = files
      .filter((file) => looksLikeSampleFill(readFileSync(file, "utf8")))
      .map((file) => path.relative(COMPONENTS_DIR, file))
      .sort();
    expect(found).toEqual([...CHOOSER_OWNERS].sort());
  });
});
