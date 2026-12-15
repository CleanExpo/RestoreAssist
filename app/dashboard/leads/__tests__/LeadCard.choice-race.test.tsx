// @vitest-environment jsdom
/**
 * RA-9098: a stage picked in the instant a card appears, or in the instant a
 * reload lands, must not be wiped by the card's own reset. React runs a
 * passive effect a moment after the card is on screen, and a pick can land in
 * that gap. These tests run without act, so React schedules its work as it
 * does in a browser.
 */
import { useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DOM_ASYNC_TIMEOUT_MS } from "@/config/vitest.dom-async-timeout";
import type { BoardLead } from "@/lib/leads/board-client";
import { LeadCard } from "../LeadCard";

const reactActEnvironment = globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean };
const T0 = "2026-12-07T01:00:00.000Z";
const T1 = "2026-12-07T02:00:00.000Z";

const lead = (updatedAt = T0): BoardLead => ({
  id: "1",
  clientId: "c-a",
  stage: "NEW",
  source: "PHONE",
  summary: "Lead 1",
  inspectionId: null,
  stageChangedAt: T0,
  createdAt: T0,
  updatedAt,
});

let root: Root;
let container: HTMLDivElement;
/** The last version whose effects, the card's and then this parent's, have all run. */
let settledVersion: number;

/** `version` is on the page, so a test can tell a new render from the card before it. */
function Board({ version, of = lead(), reloads = 0 }: { version: number; of?: BoardLead; reloads?: number }) {
  useEffect(() => {
    settledVersion = version;
  }, [version]);
  return (
    <>
      <output>{version}</output>
      <LeadCard lead={of} reloads={reloads} onMove={vi.fn()} onReload={vi.fn()} />
    </>
  );
}

const picker = () => container.querySelector("select") as HTMLSelectElement;
const shownVersion = () => container.querySelector("output")?.textContent;

/** vi.waitFor gives up after 1 s by default; a loaded runner needs the shared limit. */
const eventually = (check: () => void) => vi.waitFor(check, { timeout: DOM_ASYNC_TIMEOUT_MS });

function pick(stage: string) {
  picker().value = stage;
  picker().dispatchEvent(new Event("change", { bubbles: true }));
}

/** Render, and pick a stage as soon as that version is on the page: the earliest moment a person could. */
function renderAndPick(ui: React.ReactElement<{ version: number }>, stage: string): Promise<void> {
  return new Promise((resolve) => {
    // A MutationObserver callback runs straight after React commits the page,
    // before the scheduler gets a turn to run any passive effect still waiting.
    const observer = new MutationObserver(() => {
      if (shownVersion() !== String(ui.props.version)) return;
      observer.disconnect();
      pick(stage);
      resolve();
    });
    observer.observe(container, { childList: true, subtree: true, characterData: true });
    root.render(ui);
  });
}

/** Every effect of that version has run, and so has any render they asked for. */
async function settled(version: number) {
  await eventually(() => expect(settledVersion).toBe(version));
  await new Promise((resolve) => setTimeout(resolve, 50));
}

beforeEach(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = false;
  settledVersion = 0;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  root.unmount();
  container.remove();
  vi.unstubAllGlobals();
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});

it("keeps a stage picked as the card first appears", async () => {
  await renderAndPick(<Board version={1} />, "CONTACTED");
  await settled(1);
  expect(picker().value).toBe("CONTACTED");
});

it("loads the jobs for Won picked as the card first appears", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { code: "INTERNAL", message: "Something went wrong" } }), {
          status: 500,
          headers: { "Content-Type": "application/json" },
        }),
    ),
  );
  await renderAndPick(<Board version={1} />, "WON");
  await eventually(() => expect(container.textContent).toContain("Retry"));
  expect(picker().value).toBe("WON");
});

// Each case changes one thing only, so losing either trigger fails its own test.
it.each([
  ["a new copy of the lead", { of: lead(T1) }],
  ["a reload of the same lead", { reloads: 1 }],
])("%s clears the old choice, and keeps one made as it lands", async (_name, change) => {
  root.render(<Board version={1} />);
  await settled(1);
  pick("LOST");
  await eventually(() => expect(container.textContent).toContain("Why was it lost?"));

  root.render(<Board version={2} {...change} />);
  await settled(2);
  expect(picker().value).toBe("");

  // Back to the first lead and reload count: the same single change again.
  await renderAndPick(<Board version={3} />, "CONTACTED");
  await settled(3);
  expect(picker().value).toBe("CONTACTED");
});
