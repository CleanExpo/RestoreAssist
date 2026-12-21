/**
 * Founder ruling R5, Phill McGurk, 21/12/2026: keep selling the A$11 Payments
 * add-on while online card payments are switched off, and label it
 * "Coming soon" consistently. No change to price or purchase flow.
 *
 * One owner decides whether a pack is "coming soon" (addonComingSoon in
 * lib/billing/addon-access.ts). The catalogue sends that verdict on every
 * pack, every card drawing reads it, and the add-on guide says the same words.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as access from "@/lib/billing/addon-access";
import { PAYMENTS_ADDON, PAYMENTS_SKU } from "@/lib/billing/payments-addon";
import { RECURRING_ADDONS } from "@/lib/billing/addon-registry";

const repoRoot = join(__dirname, "..", "..", "..");
const read = (p: string) => readFileSync(join(repoRoot, p), "utf8");

type Owner = {
  addonComingSoon?: (sku: string) => boolean;
  ADDON_COMING_SOON_LABEL?: string;
};
const owner = access as unknown as Owner;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("R5 — the Payments add-on is sold and labelled Coming soon", () => {
  it("has one owner with the exact label text", () => {
    expect(typeof owner.addonComingSoon).toBe("function");
    expect(owner.ADDON_COMING_SOON_LABEL).toBe("Coming soon");
  });

  it("is coming soon while online card payments are switched off", () => {
    vi.stubEnv("INVOICE_ONLINE_PAYMENT_ENABLED", "");
    expect(owner.addonComingSoon?.(PAYMENTS_SKU)).toBe(true);
  });

  it("is not coming soon once card payments are switched on", () => {
    vi.stubEnv("INVOICE_ONLINE_PAYMENT_ENABLED", "true");
    expect(owner.addonComingSoon?.(PAYMENTS_SKU)).toBe(false);
  });

  it("labels no other pack coming soon", () => {
    vi.stubEnv("INVOICE_ONLINE_PAYMENT_ENABLED", "");
    for (const sku of Object.keys(RECURRING_ADDONS)) {
      if (sku === PAYMENTS_SKU) continue;
      expect(owner.addonComingSoon?.(sku), sku).toBe(false);
    }
  });

  it("is still for sale at A$11 a month: the owner can buy it", () => {
    vi.stubEnv("INVOICE_ONLINE_PAYMENT_ENABLED", "");
    expect(PAYMENTS_ADDON.amount).toBe(11);
    expect(access.addonFeatureLive(PAYMENTS_SKU)).toBe(true);
    const verdict = access.addonAccess({
      perSeat: false,
      holding: "none",
      featureLive: access.addonFeatureLive(PAYMENTS_SKU),
      viewer: {
        isBillingOwner: true,
        canOpenBillingPages: true,
        inOrganisation: false,
        role: "ADMIN",
        subscriptionStatus: "ACTIVE",
        trialEndsAt: null,
        hasWorkspace: { seat: true, pack: true },
      },
    });
    expect(verdict.action).toBe("buy");
  });

  it("the add-on guide opens its note with the same label", async () => {
    vi.stubEnv("INVOICE_ONLINE_PAYMENT_ENABLED", "");
    vi.resetModules();
    const { ADDON_GUIDE } = await import("@/lib/addons/addon-guide");
    expect(ADDON_GUIDE.PAYMENTS.comingSoon ?? "").toMatch(/^Coming soon\b/);
  });

  it("the catalogue sends the owner's verdict on every pack", () => {
    const src = read("app/api/addons/catalog/route.ts");
    expect(src).toMatch(/comingSoon:\s*addonComingSoon\(a\.sku\)/);
  });

  it("every card drawing shows the label when the pack is coming soon", () => {
    const src = read("components/addons/AddonCardDeck.tsx");
    // Three drawings: in-context offer, compact strip, full deck.
    const uses = src.match(/addon\.comingSoon\s*\?/g) ?? [];
    expect(uses.length).toBeGreaterThanOrEqual(3);
    expect(src).toContain("ADDON_COMING_SOON_LABEL");
    expect(src).toMatch(/comingSoon\?:\s*boolean/);
  });
});
