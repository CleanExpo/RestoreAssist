import { describe, expect, it } from "vitest";
import { contrastRatio, resolveBrandColours } from "../contrast";
import { AA_TEXT_RATIO, KIT_DEFAULT_BRAND_HEX, PALETTE, PALETTE_HEX, TEXT_PAIRS, parseHex } from "../tokens";

describe("RA-9029 kit tokens: palette B", () => {
  it("holds the agreed palette B values", () => {
    expect(PALETTE_HEX).toEqual({ paper: "#F7F6F2", ink: "#17181C", cobalt: "#1638C8" });
    expect(KIT_DEFAULT_BRAND_HEX).toBe("#1638C8");
  });

  it("every text pair the kit draws meets WCAG AA", () => {
    for (const { fg, bg } of TEXT_PAIRS) {
      expect(contrastRatio(PALETTE[fg], PALETTE[bg]), `${fg} on ${bg}`).toBeGreaterThanOrEqual(AA_TEXT_RATIO);
    }
  });

  it("parses #RRGGBB and #RGB and refuses anything else", () => {
    expect(parseHex("#1638c8")).toEqual({ r: 22, g: 56, b: 200 });
    expect(parseHex("#fff")).toEqual({ r: 255, g: 255, b: 255 });
    for (const bad of ["", "blue", "fff", "1638C8", "#12345", "#1234567", "rgb(1,2,3)", null, undefined]) {
      expect(parseHex(bad as string | null | undefined)).toBeNull();
    }
  });
});

describe("RA-9029 contrast guard (AC-5)", () => {
  it("matches the WCAG reference values for black and white", () => {
    expect(contrastRatio({ r: 0, g: 0, b: 0 }, { r: 255, g: 255, b: 255 })).toBeCloseTo(21, 5);
    expect(contrastRatio({ r: 255, g: 255, b: 255 }, { r: 255, g: 255, b: 255 })).toBeCloseTo(1, 5);
  });

  it.each(["#FFD400", "#FFFFFF"])("a contractor colour of %s never colours text or the status label", (stored) => {
    const brand = parseHex(stored)!;
    const out = resolveBrandColours(stored);
    expect(contrastRatio(brand, PALETTE.paper)).toBeLessThan(AA_TEXT_RATIO);
    expect(out.text).toEqual(PALETTE.ink);
    expect(out.text).not.toEqual(brand);
    expect(out.statusLabel).toEqual(PALETTE.ink);
    expect(out.mark).toEqual(brand);
    expect(out.degraded).toBe("low-contrast");
  });

  it("a readable contractor colour colours text, but never the status label", () => {
    const out = resolveBrandColours("#0B1F3A");
    expect(out.text).toEqual(parseHex("#0B1F3A"));
    expect(out.statusLabel).toEqual(PALETTE.ink);
    expect(out.degraded).toBeNull();
  });

  it("no colour stored uses the kit default and is not a degradation", () => {
    for (const unset of [null, undefined, "", "   "]) {
      const out = resolveBrandColours(unset);
      expect(out.text).toEqual(PALETTE.cobalt);
      expect(out.degraded).toBeNull();
    }
  });

  it("an unreadable stored colour falls back to the kit default and is recorded", () => {
    expect(resolveBrandColours("FFD400").degraded).toBe("unparseable");
    const out = resolveBrandColours("not-a-colour");
    expect(out.text).toEqual(PALETTE.cobalt);
    expect(out.mark).toEqual(PALETTE.cobalt);
    expect(out.degraded).toBe("unparseable");
  });
});
