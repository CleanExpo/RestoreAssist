/**
 * RestoreAssist document kit — design tokens (palette B).
 *
 * The only home of the new document colours. Renderers converted to the kit
 * read colours from here; nothing else spells these hex values. Document
 * design spec phase 0 (RA-9029; the spec is summarised on that ticket).
 */

export type Rgb = { readonly r: number; readonly g: number; readonly b: number };

/** Palette B, as hex. `cobalt` is the kit default brand colour. */
export const PALETTE_HEX = {
  paper: "#F7F6F2",
  ink: "#17181C",
  cobalt: "#1638C8",
} as const;

/**
 * Supporting tones from the canvas specimens (RA-9032). `muted` is secondary
 * text, `rule` draws hairlines and not-yet-reached thread steps (never text),
 * `panel` fills table heads and empty photo frames, `white` is the page.
 */
export const TONE_HEX = {
  muted: "#5A574E",
  rule: "#DEDBD2",
  panel: "#EFECE4",
  white: "#FFFFFF",
} as const;

export type ToneName = keyof typeof TONE_HEX;

export type PaletteName = keyof typeof PALETTE_HEX;

/** The colour used when a contractor has not set one (or set an unusable one). */
export const KIT_DEFAULT_BRAND_HEX = PALETTE_HEX.cobalt;

/** WCAG AA minimum for normal-size text. */
export const AA_TEXT_RATIO = 4.5;

/**
 * Text pairs the kit draws. Every pair must meet AA; the token test checks
 * each one so a later palette change cannot ship an unreadable pair.
 */
export const TEXT_PAIRS: ReadonlyArray<{ fg: PaletteName | ToneName; bg: PaletteName | ToneName }> = [
  { fg: "ink", bg: "paper" },
  { fg: "cobalt", bg: "paper" },
  { fg: "paper", bg: "ink" },
  { fg: "paper", bg: "cobalt" },
  { fg: "ink", bg: "white" },
  { fg: "ink", bg: "panel" },
  { fg: "cobalt", bg: "white" },
  { fg: "muted", bg: "white" },
  { fg: "muted", bg: "paper" },
  { fg: "muted", bg: "panel" },
];

/** Type scale in PDF points. */
export const TYPE_SCALE = {
  caption: 7.5,
  body: 9.5,
  lead: 11,
  heading: 14,
  title: 22,
} as const;

/** Spacing steps in PDF points. */
export const SPACE = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 20,
  xl: 32,
} as const;

/**
 * Parse `#RRGGBB` or `#RGB` (case-insensitive, leading `#` required) into
 * 0–255 channels. Returns null for anything else, so an unusable stored
 * colour is recorded as unparseable rather than guessed at.
 */
export function parseHex(value: string | null | undefined): Rgb | null {
  if (typeof value !== "string") return null;
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value.trim());
  if (!m) return null;
  const hex =
    m[1].length === 3
      ? m[1]
          .split("")
          .map((c) => c + c)
          .join("")
      : m[1];
  return {
    r: parseInt(hex.slice(0, 2), 16),
    g: parseInt(hex.slice(2, 4), 16),
    b: parseInt(hex.slice(4, 6), 16),
  };
}

/** Palette B and its tones as RGB channels, derived from the hex above (never re-typed). */
export const PALETTE: Readonly<Record<PaletteName | ToneName, Rgb>> = Object.fromEntries(
  Object.entries({ ...PALETTE_HEX, ...TONE_HEX }).map(([k, v]) => [k, parseHex(v) as Rgb]),
) as Record<PaletteName | ToneName, Rgb>;
