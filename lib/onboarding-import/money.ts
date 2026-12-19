/**
 * The one place the import turns text into a price (RA-9215).
 *
 * Australian and New Zealand dollars only: "1,234.50", with or without "$".
 * Anything that could mean something else is refused, never guessed, and the
 * owner fills it in. "1,5" was once read as 15.
 */
import { parseCostItemRate } from "@/lib/pricing/cost-item-rate-rule";

/** Commas only as thousands. "1.234" could be 1,234 written the European way, so it is refused too. */
const WRITTEN = /^(\d+|\d{1,3}(,\d{3})+)(\.\d+)?$/;
const TWO_WAYS = /^[1-9]\d{0,2}\.\d{3}$/;

/** A figure with nothing around it, or null. */
export function readFigure(text: string): number | null {
  return WRITTEN.test(text) && !TWO_WAYS.test(text) ? Number(text.replace(/,/g, "")) : null;
}

/** A cell or box that holds a price and nothing else: "$1,234.50" or "1234.5". */
export function readAmount(raw: string): number | null {
  return parseCostItemRate(readFigure(raw.trim().replace(/^\$\s?/, "")));
}

const FOREIGN = "US|USD|EUR|GBP|CAD|SGD|HKD|[€£¥]";
/** What may not come straight before a price: a minus, part of a word or code, another currency, a range. */
const BAD_BEFORE = [/[-–—]$/, new RegExp(`(^|[^a-z])(${FOREIGN})\\s*$`, "i"), /(^|[\s$])[\d.,]*\d\s*(-|–|—|to)\s*$/i];
/** Nor straight after it: a percentage, "k" or "million", a credit, another currency, a range. */
const BAD_AFTER = [
  /^\s*%/,
  /^\s?(k|m|mil\w*|bn|billion|thousand|hundred|cr|credit)\b/i,
  new RegExp(`^\\s*(${FOREIGN})(?![a-z])`, "i"),
  /^\s*(-|–|—|to)\s*\$?\s*\d/i,
];

type Figure = { value: number | null; dollar: boolean; cents: boolean };

function figuresIn(text: string): Figure[] {
  return Array.from(text.matchAll(/(\$\s*)?(\d(?:[\d.,]*\d)?)/g), (m) => {
    const before = text.slice(0, m.index);
    const after = text.slice(m.index + m[0].length);
    const dollar = Boolean(m[1]);
    // "D02" and "40m2" are not prices. "A$40" and "$95ea" are.
    const inWord = dollar
      ? /[a-z]$/i.test(before) && !/(^|[^a-z])(A|AU|AUD|NZ|NZD)$/i.test(before)
      : /[\w.,]$/.test(before) || /^\w/.test(after);
    const negative = /\($/.test(before) && /^\)/.test(after);
    const refused = inWord || negative || BAD_BEFORE.some((r) => r.test(before)) || BAD_AFTER.some((r) => r.test(after));
    return { value: refused ? null : readFigure(m[2]), dollar, cents: /\.\d{2}$/.test(m[2]) };
  });
}

/**
 * The prices a line states. Dollar amounts win; without any, figures written
 * with cents; without those, a whole number, but only when it is the line's
 * only one: in "24 hours 95" nothing says which is the price. A refused dollar
 * amount never falls through to a weaker reading.
 */
export function pricesIn(text: string): number[] {
  const all = figuresIn(text);
  const values = (f: Figure[]) => f.flatMap((x) => (x.value === null ? [] : [x.value]));
  const dollars = all.filter((f) => f.dollar);
  if (dollars.length) return values(dollars);
  const cents = all.filter((f) => f.cents);
  if (cents.length) return values(cents);
  const whole = values(all);
  return whole.length === 1 ? whole : [];
}
