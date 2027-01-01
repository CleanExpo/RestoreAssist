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

/**
 * A price in running text. What may follow it is a list of what is known to be
 * harmless; anything else, and the price is refused. A list of what to refuse
 * was tried first and always had one more gap: "$1 234.50", "$40 AUD".
 */
const UNIT =
  "per|p|each|ea|a|an|day|days|daily|hour|hours|hourly|hr|hrs|week|weeks|weekly|wk|month|months|monthly|night|visit|unit|item|job|room|area|metre|metres|m2|m²|m3|m³|sqm|lm|km|kg|litre|litres";
const TAX = "gst|ex|excl|excluding|exclusive|inc|incl|including|inclusive|plus|net|only|after|for";
const MAY_FOLLOW = [
  /^\s*$/,
  /^[ \t]*\n/,
  // Punctuation that ends the price, then words.
  /^[.,;:)\]]+(\s+[a-z($]|\s*$|[ \t]*\n)/i,
  new RegExp(`^\\s*[/([+]?\\s*(${UNIT}|${TAX})(?![a-z0-9])`, "i"),
  /^\s*\/\s*[a-z]/i,
  // Another price in the next column. The owner is told the line has two.
  /^\s+\$/,
];
/** The next line carries on from this one: a range, or the rest of a number. */
const CARRIES_ON = /^\s*\n\s*(to\b|[-–—]\s*\$?\s*\d|\d{3}\b)/i;
/** What may come straight before it: nothing, a word or number and a space, plain punctuation, or a dash after a word. */
const MAY_LEAD = /(^|[(:;,=|]|[\p{L}\p{N}.)²³"'][^\S\n]|[\p{L}.)]\s+[-–—]\s|[\p{L}]-?\d+\s+[-–—]\s|\n)\s*$/u;
/** Words that make it a limit or one end of a range. */
const LIMIT = /(^|[^a-z])(to|or|from|over|under|above|below|between|and|exceeding|exceeds|max|maximum|min|minimum|than|approx|about|x|by)\.?\s*$/i;
/** Anywhere before it on the line: money off, not a price. */
const MONEY_OFF = /(^|[^a-z])(less|minus|credit|discount|refund|rebate|deduct)(?![a-z])/i;

let currencies: RegExp | undefined;
/** Any currency named before the price, our own included: "AUD 40" is not $40 in New Zealand. */
function currencyBefore(before: string): boolean {
  currencies ??= new RegExp(`(^|[^A-Za-z])(${Intl.supportedValuesOf("currency").join("|")})\\s*$`);
  return currencies.test(before) || /(^|[^a-z])(usd|aud|nzd|eur|gbp)\s*$/i.test(before);
}

type Figure = { at: number; value: number | null; dollar: boolean; cents: boolean; code: boolean };

function figuresIn(text: string): Figure[] {
  return Array.from(text.matchAll(/(\$\s*)?(\d(?:[\d.,]*\d)?)/g), (m) => {
    const before = text.slice(0, m.index);
    const line = before.slice(before.lastIndexOf("\n") + 1);
    const after = text.slice(m.index + m[0].length);
    const dollar = Boolean(m[1]);
    const clear =
      MAY_FOLLOW.some((r) => r.test(after)) &&
      !CARRIES_ON.test(after) &&
      MAY_LEAD.test(before) &&
      !LIMIT.test(before) &&
      !MONEY_OFF.test(line) &&
      !currencyBefore(before) &&
      !(/\($/.test(before) && /^\)/.test(after)) &&
      // "1 234.50": without a dollar sign, nothing says where the price starts.
      (dollar || !/\d[^\S\n]*$/.test(before));
    return {
      at: m.index,
      value: clear ? readFigure(m[2]) : null,
      dollar,
      cents: /\.\d{2}$/.test(m[2]),
      // Part of a code or a size, such as "D-02" or "40m2", so never a price.
      code: !dollar && (/[a-z]-?$/i.test(before) || /^[a-z]/i.test(after)),
    };
  });
}

/**
 * The prices stated between two places in a document, read with the whole of
 * their lines around them: a quote that stops at "$40" must not hide "to $60".
 * Dollar amounts win; without any, figures written with cents; without those, a
 * whole number, but only when it is the only one: in "24 hours 95" nothing says
 * which is the price. A refused amount never falls through to a weaker reading.
 * `several` is true when the lines hold more than one amount, refused or not.
 */
export function pricesBetween(text: string, from: number, to: number): { prices: number[]; several: boolean } {
  const lineEnd = (at: number) => (text.indexOf("\n", at) < 0 ? text.length : text.indexOf("\n", at));
  const lineStart = (at: number) => (at <= 0 ? 0 : text.lastIndexOf("\n", at - 1) + 1);
  const start = lineStart(from);
  const end = lineEnd(to);
  // One more line each way, because a range can run over a line break.
  const first = lineStart(start - 1);
  const all = figuresIn(text.slice(first, lineEnd(end + 1)))
    .map((f) => ({ ...f, at: f.at + first }))
    .filter((f) => f.at >= start && f.at < end && !f.code);
  const dollars = all.filter((f) => f.dollar);
  const cents = all.filter((f) => f.cents);
  const found = dollars.length ? dollars : cents.length ? cents : all.length === 1 ? all : [];
  return {
    // One unclear amount makes the whole line unclear.
    prices: found.some((f) => f.value === null) ? [] : found.flatMap((f) => (f.at >= from && f.at < to ? [f.value!] : [])),
    several: found.length > 1,
  };
}
