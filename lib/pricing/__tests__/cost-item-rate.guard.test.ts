/**
 * RA-8602: a cost-library rate can arrive as null (hidden from a technician).
 * Screens that handled `rate` themselves crashed on it (`null.toFixed`) or
 * turned it into $0. The rule has one owner, `lib/pricing/cost-item-rate.ts`.
 *
 * Allow-list on the syntax tree. Version 1 looked for known bad calls and
 * `Number(item.rate)` slipped past; version 2 matched `.rate` as text and
 * `item?.rate` slipped past. Now the TypeScript parser finds every rate read
 * however it is spelt, and each must be the direct argument of an owner
 * function.
 *
 * Named limit: reflective reads (`Object.values(item)`, `JSON.stringify`, a
 * whole item handed to a helper outside these files) are not rate reads in
 * the tree and are not seen. The server-side redaction (moneySafe) is the
 * control for those: a hidden rate is null whatever the screen does.
 *
 * Which files: every client file that calls the cost-library or cost-item
 * routes, plus every file that receives a `LibraryPickItem` (found by
 * discovery, not a list).
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

import {
  PRICE_HIDDEN_LABEL,
  formatCostItemRate,
  isRateHidden,
  rateAmount,
  rateInputValue,
  readCostItemRate,
  type CostItemRate,
} from "@/lib/pricing/cost-item-rate";

const ROOT = path.resolve(__dirname, "../../..");
const SCAN_DIRS = ["app", "components"];
const ROUTE_USE = /["'`]\/api\/cost-(?:libraries|items)\b/;
const PICK_TYPE = /\bLibraryPickItem\b/;

/** The owner's functions: the only places a server rate may go. */
const OWNER_FUNCTIONS = new Set([
  "formatCostItemRate",
  "rateInputValue",
  "rateAmount",
  "isRateHidden",
  "readCostItemRate",
]);
/**
 * Local form state that holds what the user typed (a string), not a server
 * rate. Named here so a new local name has to be added on purpose.
 */
const LOCAL_TEXT_STATE = new Set(["itemFormData", "row.current", "updated"]);

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "__tests__" || name.startsWith("."))
      continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (
      /\.tsx?$/.test(name) &&
      !full.includes(`${path.sep}api${path.sep}`)
    )
      out.push(full);
  }
  return out;
}

/**
 * Every read of a server rate in `source` that does not go straight into an
 * owner function. Read from the TypeScript syntax tree, not the text, so
 * `item.rate`, `item?.rate`, `item!.rate`, `item["rate"]` and a destructured
 * `{ rate }` all reach the same check however they are spelt.
 *
 * In a file that reads a cost route every rate read counts (bar local text
 * state); in a file that only receives a LibraryPickItem, reads off variables
 * declared with that type count.
 */
export function rateReadsOutsideOwner(
  source: string,
  { routeUser }: { routeUser: boolean },
): string[] {
  const sf = ts.createSourceFile(
    "scan.tsx",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const pickVars = new Set<string>();
  const collect = (node: ts.Node): void => {
    if (
      (ts.isParameter(node) || ts.isVariableDeclaration(node)) &&
      node.type &&
      node.type.getText(sf) === "LibraryPickItem" &&
      ts.isIdentifier(node.name)
    )
      pickVars.add(node.name.text);
    ts.forEachChild(node, collect);
  };
  collect(sf);

  const baseText = (e: ts.Expression): string =>
    e.getText(sf).replace(/\?\./g, ".").replace(/!/g, "");
  const counts = (base: string): boolean =>
    routeUser ? !LOCAL_TEXT_STATE.has(base) : pickVars.has(base);
  const isDirectOwnerArg = (node: ts.Node): boolean => {
    const parent = node.parent;
    return (
      ts.isCallExpression(parent) &&
      parent.arguments.some((a) => a === node) &&
      ts.isIdentifier(parent.expression) &&
      OWNER_FUNCTIONS.has(parent.expression.text)
    );
  };
  const hits: string[] = [];
  const hit = (node: ts.Node): void => {
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    hits.push(`${line + 1}: ${node.getText(sf).split("\n")[0].trim()}`);
  };
  const isRateKey = (n: ts.Node | undefined): boolean =>
    !!n &&
    (ts.isIdentifier(n) || ts.isStringLiteralLike(n)) &&
    n.text === "rate";

  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node) && node.name.text === "rate") {
      if (counts(baseText(node.expression)) && !isDirectOwnerArg(node))
        hit(node);
    } else if (
      ts.isElementAccessExpression(node) &&
      isRateKey(node.argumentExpression)
    ) {
      if (counts(baseText(node.expression))) hit(node);
    } else if (ts.isObjectBindingPattern(node)) {
      const takesRate = node.elements.some((el) =>
        isRateKey(el.propertyName ?? el.name),
      );
      const owner = node.parent;
      const fromPick =
        (ts.isParameter(owner) || ts.isVariableDeclaration(owner)) &&
        ((!!owner.type && owner.type.getText(sf) === "LibraryPickItem") ||
          (ts.isVariableDeclaration(owner) &&
            !!owner.initializer &&
            pickVars.has(baseText(owner.initializer))));
      if (takesRate && (routeUser || fromPick)) hit(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

/**
 * RA-9101 item 4: every `rate` field declared in a file that reads a cost
 * route must be typed `CostItemRate` (a server rate the compiler will not let
 * the screen use as a number), optionally `| null` / `| undefined`, or
 * `string` (text the user typed). Allow-list: any other type, or none, is a
 * finding.
 *
 * Named limit (RA-9101 discovery sweep, the same kind RA-8602 hit three
 * times): this reads interface and type-literal fields only. A class field,
 * a computed key, a mapped or utility type (Record<"rate", number>) and a
 * route URL held in a variable are not seen, and a server rate wrongly typed
 * `string` passes. Those are not patched one spelling at a time; the
 * compiler test (cost-item-rate.type.test.ts) and the server (moneySafe) are
 * the controls.
 */
export function rateFieldsNotOpaque(
  source: string,
  fileName = "scan.tsx",
): string[] {
  const sf = ts.createSourceFile(
    fileName,
    source,
    ts.ScriptTarget.Latest,
    true,
    fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const allowed = new Set([
    "CostItemRate",
    "CostItemRate | null",
    "CostItemRate | undefined",
    "CostItemRate | null | undefined",
    "string",
  ]);
  const hits: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isPropertySignature(node) &&
      (ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name)) &&
      node.name.text === "rate" &&
      !(node.type && allowed.has(node.type.getText(sf).trim()))
    ) {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      hits.push(`${line + 1}: ${node.getText(sf).trim()}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

/**
 * True when `source` READS a cost route: a fetch of one with no write method.
 * A file that only sends to the routes (the estimator's "save to library")
 * holds no server rate from them; its `.rate` reads are its own data.
 */
export function readsCostRoute(source: string): boolean {
  const call = /fetch\(\s*[`"'](\/api\/cost-(?:libraries|items)[^`"']*)[`"']/g;
  for (const m of source.matchAll(call)) {
    const tail = source.slice(
      (m.index ?? 0) + m[0].length,
      (m.index ?? 0) + m[0].length + 160,
    );
    const method = /method\s*:\s*["'`](\w+)["'`]/.exec(tail);
    const closesFirst = /^\s*\)/.test(tail);
    if (closesFirst || !method || method[1].toUpperCase() === "GET")
      return true;
  }
  return false;
}

function consumers(): { rel: string; source: string; routeUser: boolean }[] {
  return SCAN_DIRS.flatMap((d) => walk(path.join(ROOT, d)))
    .map((f) => ({ f, source: readFileSync(f, "utf8") }))
    .filter(({ source }) => ROUTE_USE.test(source) || PICK_TYPE.test(source))
    .map(({ f, source }) => ({
      rel: path.relative(ROOT, f),
      source,
      routeUser: readsCostRoute(source),
    }));
}

describe("cost-library rate reads go through the owner (RA-8602)", () => {
  it("finds the screens that use the routes or the picker type (discovery works)", () => {
    const rel = consumers()
      .map((c) => c.rel)
      .sort();
    expect(rel).toEqual(
      expect.arrayContaining([
        "app/dashboard/cost-libraries/page.tsx",
        "app/dashboard/cost-libraries/[id]/bulk-editor/page.tsx",
        "components/estimation/LineItemLibraryPicker.tsx",
        "components/EstimationEngine.tsx",
      ]),
    );
  });

  it("every screen that reads a cost route declares a rate as CostItemRate (RA-9101)", () => {
    const offenders = consumers()
      .filter((c) => c.routeUser)
      .flatMap(({ rel, source }) =>
        rateFieldsNotOpaque(source, rel).map((h) => `${rel}:${h}`),
      );
    expect(offenders).toEqual([]);
  });

  it.each([
    ["interface CostItem { rate: number | null; }", 1],
    ["interface CostItem { rate: number; }", 1],
    ["type Row = { rate?: number };", 1],
    ["interface CostItem { 'rate': number | null; }", 1],
    ["interface CostItem { rate: any; }", 1],
    ["interface CostItem { rate; }", 1],
    ["interface CostItem { rate: CostItemRate; }", 0],
    ["interface CostItem { rate: CostItemRate | null; }", 0],
    ["interface CostItem { rate?: CostItemRate | null | undefined; }", 0],
    ["interface RowText { rate: string; }", 0],
  ] as const)("rate field %s gives %i finding(s)", (source, n) => {
    expect(rateFieldsNotOpaque(source)).toHaveLength(n);
  });

  it("parses a .ts file as TypeScript, so an angle-bracket cast does not hide a field", () => {
    const source =
      "const v = <number>x;\ninterface CostItem { rate: number | null; }";
    expect(rateFieldsNotOpaque(source, "lib/x.ts")).toHaveLength(1);
  });

  it("no screen reads a server rate except straight into an owner function", () => {
    const offenders = consumers().flatMap(({ rel, source, routeUser }) =>
      rateReadsOutsideOwner(source, { routeUser }).map((h) => `${rel}:${h}`),
    );
    expect(offenders).toEqual([]);
  });

  it("classifies readers by the fetch, not by the file name", () => {
    expect(readsCostRoute('await fetch("/api/cost-libraries");')).toBe(true);
    expect(readsCostRoute("await fetch(`/api/cost-libraries/${id}`);")).toBe(
      true,
    );
    expect(
      readsCostRoute(
        'fetch("/api/cost-libraries/promote", {\n method: "POST",',
      ),
    ).toBe(false);
    expect(
      readsCostRoute('fetch("/api/cost-libraries", { method: "GET" })'),
    ).toBe(true);
    const readers = consumers()
      .filter((c) => c.routeUser)
      .map((c) => c.rel)
      .sort();
    expect(readers).toEqual(
      expect.arrayContaining([
        "app/dashboard/cost-libraries/page.tsx",
        "app/dashboard/cost-libraries/[id]/page.tsx",
        "app/dashboard/cost-libraries/[id]/bulk-editor/page.tsx",
        "components/estimation/LineItemLibraryPicker.tsx",
      ]),
    );
  });

  it.each([
    ["${item.rate.toFixed(2)}", true],
    ["formatCostItemRate(Number(item.rate), item.unit)", true],
    ["const r = item.rate ?? 0;", true],
    ["rateInputValue(item.rate) + item.rate", true],
    ["formatCostItemRate(item.rate * 1.1)", true],
    ["formatCostItemRate(Number(item?.rate), item.unit)", true],
    ["formatCostItemRate(item!.rate ?? 0)", true],
    ["formatCostItemRate(Number(item?.['rate']))", true],
    ["formatCostItemRate(Number(item /* c */ . rate))", true],
    ["formatCostItemRate((item.rate as number) || 0)", true],
    ["const { rate } = item; formatCostItemRate(Number(rate));", true],
    ["const { rate: r, unit } = item;", true],
    ["items.map(({ rate }) => rate ?? 0)", true],
    ['formatCostItemRate(Number(item["rate"]))', true],
    ["(picked: LibraryPickItem) => { const { rate } = picked; }", false],
    ["(picked: LibraryPickItem) => { const rate = picked.rate; }", false],
  ] as const)("planted: %s is caught", (planted, routeUser) => {
    expect(rateReadsOutsideOwner(planted, { routeUser })).toHaveLength(1);
  });

  it.each([
    ["formatCostItemRate(item.rate, item.unit)", true],
    ["rateInputValue(row.original.rate)", true],
    ["formatCostItemRate(item?.rate, item.unit)", true],
    ["parseFloat(itemFormData.rate)", true],
    ['setItemFormData({ category: "", rate: "", unit: "" });', true],
    ["current: { ...row.current, rate: newRate },", true],
    [
      "(picked: LibraryPickItem) => { const read = readCostItemRate(picked.rate); }",
      false,
    ],
    ["const x = line.rate * 2;", false],
  ] as const)("allowed: %s passes", (source, routeUser) => {
    expect(rateReadsOutsideOwner(source, { routeUser })).toEqual([]);
  });
});

/** What a route sends, as a screen receives it: a number or null. */
const sent = (value: number | null): CostItemRate =>
  value as unknown as CostItemRate;

describe("cost-item-rate owner", () => {
  it("withholds a hidden rate everywhere, never as zero", () => {
    expect(formatCostItemRate(sent(null))).toBe(PRICE_HIDDEN_LABEL);
    expect(formatCostItemRate(undefined, "hr")).toBe(PRICE_HIDDEN_LABEL);
    expect(formatCostItemRate(sent(Number.NaN))).toBe(PRICE_HIDDEN_LABEL);
    expect(isRateHidden(sent(null))).toBe(true);
    expect(readCostItemRate(sent(null))).toEqual({ hidden: true });
    expect(rateAmount(sent(null))).toBe("");
    expect(rateInputValue(sent(null))).toBe("");
  });

  it("passes a visible rate through, zero included", () => {
    expect(formatCostItemRate(sent(65))).toBe("$65.00");
    expect(formatCostItemRate(sent(65), "hr")).toBe("$65.00/hr");
    expect(formatCostItemRate(sent(0))).toBe("$0.00");
    expect(readCostItemRate(sent(0))).toEqual({ hidden: false, amount: 0 });
    expect(isRateHidden(sent(0))).toBe(false);
    expect(rateAmount(sent(65.5))).toBe("65.50");
    expect(rateInputValue(sent(65))).toBe("65");
  });
});
