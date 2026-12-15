/**
 * RA-8772: the one way to build HTML from text in the browser.
 *
 * `html` escapes every value put into it, unless `html` itself made the value.
 * So a template cannot forget to escape: plain text stays text, and markup a
 * template writes on purpose is a SafeHtml, which nothing else can create.
 *
 * Do not add a "trust this string" function here. If text must become markup,
 * write that markup in an `html` template.
 */
import { decodeSanitizedEntities } from "@/lib/sanitize";

class SafeHtmlValue {
  readonly #markup: string;
  constructor(markup: string) {
    this.#markup = markup;
  }
  toString(): string {
    return this.#markup;
  }
}

/** Only the type leaves this file. The class does not, so nobody can forge one. */
export type SafeHtml = SafeHtmlValue;

export type HtmlValue = string | number | SafeHtml | readonly SafeHtml[];

/**
 * Some text is stored entity-encoded (sanitizeString) and some as typed. Undo
 * the encoding once, so both read as typed, then escape.
 */
function escapeText(text: string): string {
  return decodeSanitizedEntities(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function render(value: unknown): string {
  if (value instanceof SafeHtmlValue) return value.toString();
  if (Array.isArray(value)) return value.map(render).join("");
  return escapeText(String(value));
}

/**
 * Put a value only between tags or inside a quoted attribute. Escaping does
 * not make typed text safe inside a style, a script, a URL or a tag name.
 */
export function html(parts: TemplateStringsArray, ...values: HtmlValue[]): SafeHtml {
  return new SafeHtmlValue(
    parts.reduce((out, part, i) => out + render(values[i - 1]) + part),
  );
}

/** The only place that writes HTML into the page. See raw-html-guard.test.ts. */
export function setSafeHtml(element: HTMLElement, content: SafeHtml): void {
  if (!(content instanceof SafeHtmlValue))
    throw new TypeError("setSafeHtml takes only what the html tag made");
  element.innerHTML = content.toString();
}
