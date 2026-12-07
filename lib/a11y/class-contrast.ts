/**
 * RA-8964: computed contrast for Tailwind class strings, in both themes.
 *
 * jsdom has no stylesheet, so axe `color-contrast` cannot run in unit tests.
 * This resolves the `text-*` / `bg-*` classes an element carries (plus its
 * ancestors) against the real brand tokens in app/globals.css and Tailwind's
 * own theme, then applies the WCAG 2.x contrast formula. A class that cannot be
 * resolved is reported, never skipped: an unreadable check must not pass.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

export type Theme = "light" | "dark";
type Rgba = { r: number; g: number; b: number; a: number };

const ROOT = process.cwd();
const GLOBALS = readFileSync(join(ROOT, "app/globals.css"), "utf8");
const TW_THEME = readFileSync(
  join(ROOT, "node_modules/tailwindcss/theme.css"),
  "utf8",
);

/** Page surface and default text for each theme, from the app's own tokens. */
const SURFACE: Record<Theme, string> = {
  light: "brand-cloud",
  dark: "brand-canvas",
};
const DEFAULT_TEXT: Record<Theme, string> = {
  light: "brand-navy",
  dark: "white",
};

function oklchToRgba(l: number, c: number, hDeg: number, a: number): Rgba {
  const h = (hDeg * Math.PI) / 180;
  const A = c * Math.cos(h);
  const B = c * Math.sin(h);
  const l_ = (l + 0.3963377774 * A + 0.2158037573 * B) ** 3;
  const m_ = (l - 0.1055613458 * A - 0.0638541728 * B) ** 3;
  const s_ = (l - 0.0894841775 * A - 1.291485548 * B) ** 3;
  const lin = [
    4.0767416621 * l_ - 3.3077115913 * m_ + 0.2309699292 * s_,
    -1.2684380046 * l_ + 2.6097574011 * m_ - 0.3413193965 * s_,
    -0.0041960863 * l_ - 0.7034186147 * m_ + 1.707614701 * s_,
  ];
  const [r, g, b] = lin.map((v) => {
    const x = Math.min(1, Math.max(0, v));
    const e = x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055;
    return Math.round(e * 255);
  });
  return { r, g, b, a };
}

function parseColour(raw: string): Rgba | null {
  const v = raw.trim();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(v);
  if (hex) {
    let h = hex[1];
    if (h.length === 3) h = [...h].map((c) => c + c).join("");
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
      a: 1,
    };
  }
  const ok = /^oklch\(\s*([\d.]+%?)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+%?))?\s*\)$/.exec(
    v,
  );
  if (ok) {
    const L = ok[1].endsWith("%") ? parseFloat(ok[1]) / 100 : parseFloat(ok[1]);
    const alpha = ok[4]
      ? ok[4].endsWith("%")
        ? parseFloat(ok[4]) / 100
        : parseFloat(ok[4])
      : 1;
    return oklchToRgba(L, parseFloat(ok[2]), parseFloat(ok[3]), alpha);
  }
  return null;
}

const tokenCache = new Map<string, Rgba | null>();

/** Resolve a colour name such as `brand-cloud`, `white` or `emerald-600`. */
export function resolveColourName(name: string): Rgba | null {
  if (tokenCache.has(name)) return tokenCache.get(name) ?? null;
  let out: Rgba | null = null;
  if (name === "white") out = { r: 255, g: 255, b: 255, a: 1 };
  else if (name === "black") out = { r: 0, g: 0, b: 0, a: 1 };
  else {
    const esc = name.replace(/[-]/g, "\\-");
    const re = new RegExp(`--color-${esc}:\\s*([^;]+);`);
    const m = re.exec(GLOBALS) ?? re.exec(TW_THEME);
    if (m) out = parseColour(m[1]);
  }
  tokenCache.set(name, out);
  return out;
}

/** Colour of a class suffix, e.g. `brand-navy/5` -> navy at 5% alpha. */
function colourFromSuffix(suffix: string): Rgba | null {
  const [name, alphaRaw] = suffix.split("/");
  const base = resolveColourName(name);
  if (!base) return null;
  const alpha = alphaRaw === undefined ? 1 : parseFloat(alphaRaw) / 100;
  if (Number.isNaN(alpha)) return null;
  return { ...base, a: base.a * alpha };
}

function over(top: Rgba, bottom: Rgba): Rgba {
  const a = top.a + bottom.a * (1 - top.a);
  const ch = (t: number, b: number) =>
    Math.round((t * top.a + b * bottom.a * (1 - top.a)) / (a || 1));
  return { r: ch(top.r, bottom.r), g: ch(top.g, bottom.g), b: ch(top.b, bottom.b), a };
}

function luminance({ r, g, b }: Rgba): number {
  const f = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

export function contrastRatio(a: Rgba, b: Rgba): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

export type Resolved = { colour?: Rgba; unresolved?: string };

const COLOUR_WORD =
  /^(brand|white|black|red|green|amber|emerald|slate|gray|blue|yellow|orange|zinc|neutral|stone|sky|indigo|violet|purple|pink|rose|teal|cyan|lime|fuchsia)\b/;

/**
 * Active colour class for `prefix` ("text" or "bg") in a theme. Variants other
 * than `dark:` (hover, active, disabled, md ...) are ignored: they describe a
 * transient state, and the resting state is what a reader sees.
 */
function pick(classes: string[], prefix: "text" | "bg", theme: Theme): Resolved {
  let light: string | undefined;
  let dark: string | undefined;
  for (const raw of classes) {
    const isDark = raw.startsWith("dark:");
    const cls = isDark ? raw.slice(5) : raw;
    if (cls.includes(":") || !cls.startsWith(`${prefix}-`)) continue;
    const suffix = cls.slice(prefix.length + 1);
    // text-sm, bg-cover and the like are not colours.
    if (!COLOUR_WORD.test(suffix)) continue;
    if (isDark) dark = suffix;
    else light = suffix;
  }
  const chosen = theme === "dark" ? (dark ?? light) : light;
  if (chosen === undefined) return {};
  const colour = colourFromSuffix(chosen);
  return colour ? { colour } : { unresolved: `${prefix}-${chosen}` };
}

export type Reading = {
  fg: Rgba;
  bg: Rgba;
  ratio: number;
  unresolved?: string;
};

/**
 * Contrast of an element's text. `chain` is the class strings from the element
 * up to the outermost ancestor under test; the page surface sits beneath it.
 */
export function readingFor(chain: string[], theme: Theme): Reading {
  const lists = chain.map((c) => c.split(/\s+/).filter(Boolean));
  let unresolved: string | undefined;

  let bg = resolveColourName(SURFACE[theme]) as Rgba;
  for (let i = lists.length - 1; i >= 0; i--) {
    const r = pick(lists[i], "bg", theme);
    if (r.unresolved) unresolved = r.unresolved;
    if (r.colour) bg = over(r.colour, bg);
  }

  let fg: Rgba | undefined;
  for (const list of lists) {
    const r = pick(list, "text", theme);
    if (r.unresolved) unresolved = r.unresolved;
    if (r.colour) {
      fg = r.colour;
      break;
    }
  }
  const text = fg ?? (resolveColourName(DEFAULT_TEXT[theme]) as Rgba);
  const flat = over(text, bg);
  return { fg: flat, bg, ratio: contrastRatio(flat, bg), unresolved };
}
