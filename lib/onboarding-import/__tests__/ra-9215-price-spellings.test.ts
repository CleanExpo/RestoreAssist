import { expect, it } from "vitest";
import { pricesStated } from "@/lib/onboarding-import/pdf";

/**
 * RA-9215: every mix of a number, what comes before it and what comes after it,
 * marked by whether a person would call it a plain local price. Single examples
 * kept missing the next spelling.
 */
const NUM: [string, number[]][] = [
  ["40", [40]], ["40.00", [40]], ["1,234.50", [1234.5]], ["1 234.50", []], ["1 234", []], ["1\u202f234,50", []],
  ["1.234,50", []], ["1,5", []], ["40,-", []], ["1'234.50", []], ["12 345 678.00", []], ["40.5.0", []], ["40\u00a0000", []],
];
const BEFORE: [string, boolean][] = [
  ["", true], ["$", true], ["$ ", true], ["(", true], ["US$", false], ["A$", false], ["C$", false], ["R$", false], ["€", false], ["£ ", false], ["USD ", false],
  ["INR ", false], ["-", false], ["-$", false], ["- $", true], ["–$", false], ["\u2212$", false], ["$-", false], ["~$", false], ["<$", false], [">$", false], ["≥ $", false],
  ["up to $", false], ["from $", false], ["$30-", false], ["$30 - ", false], ["$30 – $", false], ["$30/$", false], ["#", false], ["No.", false],
];
const AFTER: [string, boolean][] = [
  ["", true], [" per day", true], ["/day", true], [" ex GST", true], [" + GST", true], [".", true], [" each", true],
  [" to $60", false], [" - 60", false], ["-60", false], [" – $60", false], [" ~ $60", false], ["/60", false], [" or 60", false], [" AUD", false], ["AUD", false], [" CHF", false], ["€", false], [" €", false],
  [" k", false], ["k", false], ["K", false], ["m", false], ["M", false], [" million", false], [" mn", false], [" thou", false], ["%", false], [" %", false], [" pc", false], [" percent", false], [" CR", false], ["-", false], [" -", false], [" DR", false],
  ["c", false], [" cents", false], ["+", false], [" and above", false], [" 000", false], [" x 3", false], ["*", false], [" hundred", false], ["e3", false], ["^2", false],
];
it("reads every plain price, and no other, however the line is written or the quote is cut", () => {
  const wrong: string[] = [];
  const lost: string[] = [];
  for (const [n, vals] of NUM)
    for (const [b, bOk] of BEFORE)
      for (const [a, aOk] of AFTER) {
        const close = b === "(" ? ")" : "";
        const doc = `Schedule\nCall-out ${b}${n}${a}${close}\nNext line`;
        const start = doc.indexOf("Call-out");
        const whole = doc.slice(start, doc.length - 10);
        const ok = bOk && aOk && vals.length > 0 && !(b === "(" && a === "");
        // The whole line, and the line cut straight after the number.
        for (const q of [whole, doc.slice(start, start + 9 + b.length + n.length), `Call-out ${b}${n.split(/[\s\u00a0\u202f]/)[0]}`]) {
          const { prices } = pricesStated(q, doc);
          if (!ok && prices.length) wrong.push(`${JSON.stringify(doc.split("\n")[1])} quote ${JSON.stringify(q)} => ${prices}`);
          if (ok && q === whole && prices.join() !== vals.join()) lost.push(`${JSON.stringify(doc.split("\n")[1])} => ${prices}`);
        }
      }
  expect(wrong.slice(0, 20)).toEqual([]);
  expect(lost.slice(0, 20)).toEqual([]);
}, 30_000);
