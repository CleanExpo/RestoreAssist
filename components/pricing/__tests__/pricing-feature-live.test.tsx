// @vitest-environment jsdom
/**
 * RA-8845: the public /pricing page must not price or count a pack as buyable
 * while its feature cannot work.
 *
 * Floor Plan Underlay unlocks only the listing-site import, and a fetched plan
 * cannot be saved yet (`UNDERLAY_URL_SAVE_BUILT` is false in
 * lib/sketch/underlay-import-flag.ts). The add-ons card and checkout already
 * ask `addonFeatureLive`; this pins the pricing page to the same answer.
 *
 * The env switch is stubbed ON in every case, so the pack must read
 * unavailable even with the switch open. The first block uses the real flag
 * module (the shipped code); the control mocks the module to the built state
 * and expects the pack priced and counted again, so the test cannot pass by
 * hiding the pack unconditionally.
 */
import "@testing-library/jest-dom/vitest";
import { cleanup, render, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { RECURRING_ADDONS } from "@/lib/billing/addon-registry";
import { FLOORPLAN_UNDERLAY_ADDON } from "@/lib/billing/floorplan-underlay-addon";
import { BOOKKEEPING_ADDON } from "@/lib/billing/bookkeeping-addon";

const ALL = Object.values(RECURRING_ADDONS).length;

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

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("NEXT_PUBLIC_UNDERLAY_URL_IMPORT", "1");
});

afterEach(() => {
  cleanup();
  vi.doUnmock("@/lib/sketch/underlay-import-flag");
  vi.unstubAllEnvs();
});

async function renderPricing() {
  const { CostDisclosure } = await import("@/components/pricing/CostDisclosure");
  const { TierComparison } = await import("@/components/pricing/TierComparison");
  const cost = render(<CostDisclosure />);
  const tiers = render(<TierComparison />);
  return { cost: cost.container, tiers: tiers.container };
}

function addonRow(container: HTMLElement, name: string): HTMLElement {
  const header = within(container).getByRole("rowheader", { name });
  const row = header.closest("tr");
  if (!row) throw new Error(`no table row for ${name}`);
  return row as HTMLElement;
}

describe("public pricing while a fetched plan cannot be saved (real flag module)", () => {
  it("shows Floor Plan Underlay as not available, with no price", async () => {
    const { cost } = await renderPricing();
    const row = addonRow(cost, FLOORPLAN_UNDERLAY_ADDON.name);
    expect(row).toHaveTextContent("Not available yet");
    // Any currency amount, not only today's $11, is a price for a pack that
    // cannot be bought.
    expect(row.textContent ?? "").not.toMatch(/\$\s*\d/);
    expect(row.textContent ?? "").not.toMatch(/\bper\s+(month|year|week|seat)\b/i);
  });

  it("does not tell the buyer the unavailable pack can be switched on", async () => {
    const { cost } = await renderPricing();
    const text = cost.textContent ?? "";
    expect(text).toContain(
      "A pack marked Not available yet cannot be bought or switched on, and shows no price.",
    );
    expect(text).not.toContain("Each is a separate recurring subscription you switch on yourself");
  });

  it("still prices a pack whose feature is live", async () => {
    const { cost } = await renderPricing();
    const row = addonRow(cost, BOOKKEEPING_ADDON.name);
    expect(row).toHaveTextContent("$11");
    expect(row).not.toHaveTextContent("Not available yet");
  });

  it("counts only packs that can be bought in the plan comparison", async () => {
    const { tiers } = await renderPricing();
    const text = tiers.textContent ?? "";
    expect(text).toContain(`They are ${ALL - 1} optional recurring add-ons`);
    expect(text).not.toContain(`They are ${ALL} optional recurring add-ons`);
  });

  it("explains the gap between the count and the full list (RA-8889)", async () => {
    const { tiers } = await renderPricing();
    const text = tiers.textContent ?? "";
    expect(text).toContain(
      `They are ${ALL - 1} optional recurring add-ons you can switch on today, from $11 per month each, itemised in full in the cost disclosure below, which also lists 1 more that is not available yet.`,
    );
  });
});

describe("control: once a fetched plan can be saved", () => {
  it("prices and counts Floor Plan Underlay again", async () => {
    vi.doMock("@/lib/sketch/underlay-import-flag", async (importOriginal) => {
      const real =
        await importOriginal<typeof import("@/lib/sketch/underlay-import-flag")>();
      return {
        ...real,
        UNDERLAY_URL_SAVE_BUILT: true,
        isUnderlayUrlImportEnabled: () =>
          real.parseUnderlayUrlImportEnv(
            process.env.NEXT_PUBLIC_UNDERLAY_URL_IMPORT,
          ),
      };
    });
    const { cost, tiers } = await renderPricing();
    const row = addonRow(cost, FLOORPLAN_UNDERLAY_ADDON.name);
    expect(row).toHaveTextContent("$11");
    expect(row).not.toHaveTextContent("Not available yet");
    expect(cost.textContent ?? "").not.toContain("A pack marked Not available yet");
    const tierText = tiers.textContent ?? "";
    expect(tierText).toContain(
      `They are ${ALL} optional recurring add-ons you can switch on today, from $11 per month each, itemised in full in the cost disclosure below.`,
    );
    expect(tierText).not.toContain("not available yet");
  });
});
