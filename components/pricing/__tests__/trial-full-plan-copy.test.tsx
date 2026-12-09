// @vitest-environment jsdom
/**
 * RA-8728 / D-030: a current trial has external integrations, the add-on packs
 * on sale and technician seats without buying them. These surfaces said
 * otherwise before that ruling. Report depth is unchanged (Basic only), which
 * lib/__tests__/pricing-integrity.test.ts and the features-copy test hold.
 *
 * Nor may the new wording claim more than a trial gets: a pack whose feature is
 * switched off is not on, so no line may say "everything" or "every pack".
 */
import "@testing-library/jest-dom/vitest";
import { cleanup, render } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { TierComparison } from "@/components/pricing/TierComparison";
import { PAID_ADDS, TRIAL_INCLUDES } from "@/app/features/features-copy";
import { getHomeFaqs } from "@/components/landing/home/homeContent";
import { TRIAL_FULL_PLAN_REASON } from "@/lib/billing/addon-access";
import { PRICING_CONFIG } from "@/lib/pricing";

beforeAll(() => {
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    },
  );
});

afterEach(cleanup);

const source = (path: string) =>
  readFileSync(join(process.cwd(), path), "utf8").replace(/\s+/g, " ");

/** The trial cell of one comparison row: the element after its capability name. */
function trialCell(container: HTMLElement, capability: string): string {
  const names = Array.from(container.querySelectorAll("div")).filter(
    (el) => el.textContent === capability,
  );
  expect(names).toHaveLength(1);
  return names[0].nextElementSibling?.textContent ?? "";
}

const OVERSTATED = /everything|every pack|all packs|every add-on|unlimited/i;

describe("wording a current trial reads (D-030)", () => {
  it("the comparison table says a trial can switch integrations on", () => {
    const { container } = render(<TierComparison />);
    const cell = trialCell(container, "Integrations");
    expect(cell).not.toMatch(/subscription required/i);
    expect(cell).toMatch(/switch on during your trial/i);
    expect(cell).not.toMatch(OVERSTATED);
    // Report packs are still sold only to subscribers.
    expect(trialCell(container, "Top up with extra report packs")).toMatch(
      /subscription required/i,
    );
  });

  it("the Features page lists integrations and add-ons for the trial", () => {
    const trial = TRIAL_INCLUDES.join(" | ");
    expect(trial).toMatch(/add-on packs and integrations/i);
    expect(trial).toMatch(/until the trial ends/i);
    expect(trial).not.toMatch(OVERSTATED);
    // Paying keeps the packs; it is not what first opens them.
    expect(PAID_ADDS.join(" | ")).not.toMatch(/optional add-ons, including/i);
    expect(PAID_ADDS.join(" | ")).toMatch(/keep after the trial/i);
  });

  it("the pricing description and page lead no longer say basic features", () => {
    const description = PRICING_CONFIG.free.description;
    expect(description).not.toMatch(/basic features/i);
    expect(description).toMatch(/basic reports/i);
    expect(description).toMatch(/add-ons and integrations/i);
    expect(description).not.toMatch(OVERSTATED);
    const page = source("app/pricing/page.tsx");
    expect(page).not.toMatch(/and basic features/i);
    expect(page).toMatch(/add-ons and integrations until it ends/i);
  });

  it("both team FAQs say a trial adds technicians without buying seats", () => {
    const home = getHomeFaqs().find((f) => f.q === "How do I add my team?");
    const dawn = source("components/landing/home/FAQSection.tsx");
    for (const answer of [home?.a ?? "", dawn]) {
      expect(answer).toMatch(
        /during the free trial you can add field technicians without buying seats/i,
      );
      expect(answer).not.toMatch(/each field technician needs a paid seat/i);
      expect(answer).toMatch(
        /on the paid plan, each field technician needs a seat/i,
      );
    }
  });

  it("the add-ons guide and card no longer shut packs out of a trial", () => {
    const guide = source("components/addons/SimpleWalkthrough.tsx");
    expect(guide).not.toMatch(/only technician seats can be added/i);
    expect(guide).toMatch(/at no extra charge until the trial ends/i);
    expect(TRIAL_FULL_PLAN_REASON).toMatch(/free during your trial/i);
    expect(TRIAL_FULL_PLAN_REASON).not.toMatch(OVERSTATED);
  });
});
