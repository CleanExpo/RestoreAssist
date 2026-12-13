/**
 * RA-9101 item 4: a cost-library rate from the server is a type the compiler
 * will not let a screen use as a number.
 *
 * The RA-8602 screen guard reads the syntax tree and was bypassed three times
 * (Number(item.rate), item?.rate, Number(visibleRate(item.rate))), each time a
 * hidden rate (null) turned into $0.00. This test asks the TypeScript compiler
 * itself: each snippet below compiles against the real owner module, and every
 * way of using a rate as a number must be a compile error.
 *
 * Named limit: Number(), String(), parseFloat() and template strings accept
 * any type, so the compiler cannot refuse them. The owner hands out no plain
 * number to put in them (visibleRate is gone), and the syntax-tree guard
 * (cost-item-rate.guard.test.ts) refuses a raw rate read in a screen. The
 * server (moneySafe) remains the blocking control.
 */
import { describe, expect, it } from "vitest";
import path from "node:path";
import ts from "typescript";

const ROOT = path.resolve(__dirname, "../../..");
const SNIPPET = path.join(ROOT, "lib/pricing/__tests__/__rate_snippet__.ts");

const HEADER = `
import {
  formatCostItemRate,
  isRateHidden,
  rateAmount,
  rateInputValue,
  readCostItemRate,
  type CostItemRate,
} from "@/lib/pricing/cost-item-rate";
declare const item: { rate: CostItemRate; unit: string };
declare const plain: number;
declare const maybe: number | null;
`;

const options: ts.CompilerOptions = {
  strict: true,
  noEmit: true,
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  baseUrl: ROOT,
  paths: { "@/*": ["./*"] },
  skipLibCheck: true,
  types: [],
};

/** Compile one snippet against the real owner; return its error messages. */
function errorsFor(body: string, withHeader = true): string[] {
  const text = (withHeader ? HEADER : "") + body;
  const host = ts.createCompilerHost(options);
  const base = host.getSourceFile.bind(host);
  host.getSourceFile = (name, lang, onError, create) =>
    path.resolve(name) === SNIPPET
      ? ts.createSourceFile(name, text, lang)
      : base(name, lang, onError, create);
  const base2 = host.fileExists.bind(host);
  host.fileExists = (name) => path.resolve(name) === SNIPPET || base2(name);
  const program = ts.createProgram([SNIPPET], options, host);
  const sf = program.getSourceFile(SNIPPET);
  // A syntax error is never an acceptable "refusal": the snippet must parse.
  const syntax = sf ? program.getSyntacticDiagnostics(sf) : [];
  if (syntax.length > 0) return ["SYNTAX: snippet does not parse"];
  return ts
    .getPreEmitDiagnostics(program)
    .filter((d) => d.file && path.resolve(d.file.fileName) === SNIPPET)
    .map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
}

/** Type errors only: fails the test on a snippet that does not parse. */
function typeErrorsFor(body: string): string[] {
  const errors = errorsFor(body);
  expect(errors.filter((e) => e.startsWith("SYNTAX:"))).toEqual([]);
  return errors;
}

describe("a cost-library rate cannot be used as a number (RA-9101 item 4)", () => {
  it("accepts every owner function (positive control)", () => {
    expect(
      errorsFor(`
const a: string = formatCostItemRate(item.rate, item.unit);
const b: string = rateAmount(item.rate);
const c: string = rateInputValue(item.rate);
const d: boolean = isRateHidden(item.rate);
const r = readCostItemRate(item.rate);
const e: number | undefined = r.hidden ? undefined : r.amount;
`),
    ).toEqual([]);
  });

  it.each([
    ["arithmetic", "const n = item.rate * 1.1;", "const n = plain * 1.1;"],
    ["a number method", "const s = item.rate.toFixed(2);", "const s = plain.toFixed(2);"],
    ["assignment to a number", "const n: number = item.rate;", "const n: number = plain;"],
    ["?? 0 into a number", "const n: number = item.rate ?? 0;", "const n: number = maybe ?? 0;"],
    ["a Math call", "const n = Math.round(item.rate);", "const n = Math.round(plain);"],
    ["a comparison with a number", "const b = item.rate > 0;", "const b = plain > 0;"],
    [
      "a line-item rate field",
      "const line: { rate: number } = { rate: item.rate };",
      "const line: { rate: number } = { rate: plain };",
    ],
    [
      "the owner's read result used as a number",
      "const n: number = readCostItemRate(item.rate);",
      "const n: number = plain;",
    ],
    [
      "the amount read without checking hidden",
      "const n: number = readCostItemRate(item.rate).amount;",
      "const r = readCostItemRate(item.rate);\nconst n: number = r.hidden ? 0 : r.amount;",
    ],
  ])("refuses %s", (_name, body, twin) => {
    // The header alone compiles, so an error comes from the snippet, never
    // from a missing import; the snippet must parse.
    expect(errorsFor("")).toEqual([]);
    expect(typeErrorsFor(body).length).toBeGreaterThan(0);
    // Control: the same statement on a plain number (or after checking
    // hidden) compiles, so the refusal is caused by the rate type itself.
    expect(typeErrorsFor(twin)).toEqual([]);
  });

  it("a snippet that does not parse is never counted as a refusal", () => {
    expect(errorsFor("const n = item.rate * 1.1; const oops = ;")).toEqual([
      "SYNTAX: snippet does not parse",
    ]);
  });

  it("the owner no longer exports a helper that returns a plain number or null", () => {
    expect(
      errorsFor(
        `import { visibleRate } from "@/lib/pricing/cost-item-rate";\nexport const v = visibleRate;`,
        false,
      ),
    ).not.toEqual([]);
  });
});
