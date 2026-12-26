/**
 * Address to layout (17/12/2026): floor plans come from lawful sources only
 * (phone scan, building outline, the homeowner's own plan). The listing-scrape
 * path for floor plans must stay shut, and realestate.com.au must stay out.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  UNDERLAY_URL_SAVE_BUILT,
  isUnderlayUrlImportEnabled,
} from "@/lib/sketch/underlay-import-flag";
import {
  ALLOWED_SCRAPE_HOSTS,
  sanitizeFallbackSources,
  scrapeHostLabel,
} from "@/lib/scraping/safe-fetch";

const prev = process.env.NEXT_PUBLIC_UNDERLAY_URL_IMPORT;
afterEach(() => {
  if (prev === undefined) delete process.env.NEXT_PUBLIC_UNDERLAY_URL_IMPORT;
  else process.env.NEXT_PUBLIC_UNDERLAY_URL_IMPORT = prev;
});

describe("listing floor-plan import stays shut", () => {
  it("has no save path built", () => {
    expect(UNDERLAY_URL_SAVE_BUILT).toBe(false);
  });

  it("stays off even when the env switch is turned on", () => {
    process.env.NEXT_PUBLIC_UNDERLAY_URL_IMPORT = "true";
    expect(isUnderlayUrlImportEnabled()).toBe(false);
  });

  it("never allows realestate.com.au as a host, label or fallback", () => {
    expect([...ALLOWED_SCRAPE_HOSTS].some((h) => h.includes("realestate"))).toBe(false);
    expect(scrapeHostLabel("https://www.realestate.com.au/x")).toBe("unknown");
    expect(sanitizeFallbackSources(["realestate"])).toEqual([]);
  });
});
