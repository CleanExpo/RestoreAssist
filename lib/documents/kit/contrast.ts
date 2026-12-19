/**
 * RestoreAssist document kit — contrast guard (RA-9029, spec §10, AC-5).
 *
 * A contractor's brand colour is merged into documents. Below WCAG AA (4.5:1)
 * on paper it is used only for non-text marks; text falls back to ink. The
 * status label (PRELIMINARY / FINAL) never takes the brand colour at all.
 */

import { AA_TEXT_RATIO, KIT_DEFAULT_BRAND_HEX, PALETTE, parseHex, type Rgb } from "./tokens";

function channel(c: number): number {
  const s = c / 255;
  return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
}

/** WCAG 2.x relative luminance. */
export function relativeLuminance(rgb: Rgb): number {
  return 0.2126 * channel(rgb.r) + 0.7152 * channel(rgb.g) + 0.0722 * channel(rgb.b);
}

/** WCAG 2.x contrast ratio, from 1 to 21. */
export function contrastRatio(a: Rgb, b: Rgb): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const [hi, lo] = la >= lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

export type DegradeReason = "unparseable" | "low-contrast";

export interface BrandColours {
  /** Colour for brand marks that carry no text (rules, bars, the thread line). */
  mark: Rgb;
  /** Colour for brand-coloured text. Ink when the brand colour fails AA on paper. */
  text: Rgb;
  /** Colour for the status label. Always ink; never the brand colour. */
  statusLabel: Rgb;
  /**
   * Set when a stored colour could not be used as given, with the reason.
   * No colour stored is not a degradation: the kit default applies.
   */
  degraded: DegradeReason | null;
}

/**
 * Resolve a contractor's stored colour into the colours the kit may draw with.
 * Never throws; an unusable colour falls back to the kit default.
 */
export function resolveBrandColours(stored: string | null | undefined): BrandColours {
  const statusLabel = PALETTE.ink;
  const fallback = parseHex(KIT_DEFAULT_BRAND_HEX) as Rgb;
  if (stored == null || (typeof stored === "string" && stored.trim() === "")) {
    return { mark: fallback, text: fallback, statusLabel, degraded: null };
  }
  const brand = parseHex(stored);
  if (!brand) {
    return { mark: fallback, text: fallback, statusLabel, degraded: "unparseable" };
  }
  if (contrastRatio(brand, PALETTE.paper) < AA_TEXT_RATIO) {
    return { mark: brand, text: PALETTE.ink, statusLabel, degraded: "low-contrast" };
  }
  return { mark: brand, text: brand, statusLabel, degraded: null };
}
