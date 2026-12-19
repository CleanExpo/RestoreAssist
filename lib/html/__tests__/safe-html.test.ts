// @vitest-environment jsdom
/** RA-8772: plain values are always escaped; only the tag can make markup. */
import { describe, expect, it } from "vitest";
import * as safeHtml from "@/lib/html/safe-html";

const { html, setSafeHtml } = safeHtml;

describe("html", () => {
  it("escapes the five characters that can end text or an attribute", () => {
    expect(String(html`<i title="${`<>&"'`}">${`<>&"'`}</i>`)).toBe(
      `<i title="&lt;&gt;&amp;&quot;&#039;">&lt;&gt;&amp;&quot;&#039;</i>`,
    );
  });

  it("keeps markup made by the tag, one value or a list, and never escapes it twice", () => {
    const cell = (text: string) => html`<td>${text}</td>`;
    expect(String(html`<tr>${cell("a & b")}${[cell("c"), cell("<d>")]}</tr>`)).toBe(
      "<tr><td>a &amp; b</td><td>c</td><td>&lt;d&gt;</td></tr>",
    );
  });

  it("reads entity-encoded stored text as typed, once", () => {
    expect(String(html`${"O&#x27;Brien"}`)).toBe("O&#039;Brien");
    expect(String(html`${"&amp;lt;"}`)).toBe("&amp;lt;");
    expect(String(html`${"&lt;img&gt;"}`)).toBe("&lt;img&gt;");
  });

  it("prints numbers, including 0, and a value in every position", () => {
    expect(String(html`${0}-${"x"}-${1.5}`)).toBe("0-x-1.5");
  });

  it.each([
    ["a String object", new String("<b>")],
    ["an object with toString", { toString: () => "<b>" }],
    ["a list of plain strings", ["<b>"]],
    ["a look-alike", Object.assign(Object.create(Object.getPrototypeOf(html`x`)), { markup: "<b>" })],
  ])("does not trust %s", (_name, value) => {
    let out = "";
    try {
      out = String(html`${value as never}`);
    } catch {
      // A look-alike has no private markup to read: refusing is also safe.
    }
    expect(out).not.toContain("<b>");
  });
});

describe("setSafeHtml", () => {
  it("writes what the tag made", () => {
    const el = document.createElement("div");
    setSafeHtml(el, html`<b>${"<i>"}</b>`);
    expect(el.innerHTML).toBe("<b>&lt;i&gt;</b>");
  });

  it("refuses a plain string and leaves the element alone", () => {
    const el = document.createElement("div");
    expect(() => setSafeHtml(el, "<b>x</b>" as never)).toThrow(TypeError);
    expect(el.childNodes).toHaveLength(0);
  });
});

it("exports nothing that turns a plain string into markup", () => {
  expect(Object.keys(safeHtml).sort()).toEqual(["html", "setSafeHtml"]);
});
