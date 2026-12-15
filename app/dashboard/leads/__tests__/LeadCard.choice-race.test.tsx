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
import type { BoardLead } from "@/lib/leads/board-client";
import { LeadCard } from "../LeadCard";

const reactActEnvironment = globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean };
const T0 = "2026-12-07T01:00:00.000Z";
const T1 = "2026-12-07T02:00:00.000Z";

const lead = (fields: Partial<BoardLead> = {}): BoardLead => ({
  id: "1",
  clientId: "c-a",
  stage: "NEW",
  source: "PHONE",
  summary: "Lead 1",
  inspectionId: null,
  stageChangedAt: T0,
  createdAt: T0,
  updatedAt: T0,
  ...fields,
});

let root: Root;
let container: HTMLDivElement;
/** How many times React has run passive effects. The parent's run after the card's. */
let passiveRuns: number;

function Board({ of, reloads = 0 }: { of: BoardLead; reloads?: number }) {
  useEffect(() => {
    passiveRuns += 1;
  }, [of, reloads]);
  return <LeadCard lead={of} reloads={reloads} onMove={vi.fn()} onReload={vi.fn()} />;
}

const picker = () => container.querySelector("select") as HTMLSelectElement;

function pick(stage: string) {
  picker().value = stage;
  picker().dispatchEvent(new Event("change", { bubbles: true }));
}

/** Render, and pick a stage as soon as the new card is in the page: the earliest moment a person could. */
function renderAndPick(ui: React.ReactNode, stage: string): Promise<void> {
  return new Promise((resolve) => {
    // A MutationObserver callback runs straight after React commits the page,
    // before the scheduler gets a turn to run any passive effect still waiting.
    const observer = new MutationObserver(() => {
      if (!picker()) return;
      observer.disconnect();
      pick(stage);
      resolve();
    });
    observer.observe(container, { childList: true, subtree: true, characterData: true });
    root.render(ui);
  });
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

beforeEach(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = false;
  passiveRuns = 0;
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
  await renderAndPick(<Board of={lead()} />, "CONTACTED");
  await vi.waitFor(() => expect(passiveRuns).toBe(1));
  await settle();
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
  await renderAndPick(<Board of={lead()} />, "WON");
  await vi.waitFor(() => expect(container.textContent).toContain("Retry"));
  expect(picker().value).toBe("WON");
});

it("a new copy of the lead clears the old choice, and keeps one made as it lands", async () => {
  await renderAndPick(<Board of={lead()} />, "");
  await vi.waitFor(() => expect(passiveRuns).toBe(1));
  pick("LOST");
  await vi.waitFor(() => expect(picker().value).toBe("LOST"));
  await settle();

  root.render(<Board of={lead({ updatedAt: T1, summary: "Lead 1 (edited)" })} reloads={1} />);
  await vi.waitFor(() => expect(passiveRuns).toBe(2));
  await settle();
  expect(picker().value).toBe("");

  const again = lead({ updatedAt: T0, summary: "Lead 1 (edited again)" });
  await renderAndPick(<Board of={again} reloads={2} />, "CONTACTED");
  await vi.waitFor(() => expect(passiveRuns).toBe(3));
  await settle();
  expect(picker().value).toBe("CONTACTED");
});
