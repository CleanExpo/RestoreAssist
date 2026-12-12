/**
 * RA-8602: a cost-library rate can arrive as null (hidden from a technician).
 * Screens that handled `rate` themselves crashed on it (`null.toFixed`) or
 * turned it into $0. The rule has one owner, `lib/pricing/cost-item-rate.ts`.
 *
 * Allow-list, not deny-list. The first version of this guard looked for known
 * bad calls (`rate.toFixed(`) and the review showed `Number(item.rate)` slipped
 * past it. Now every read of a server rate must be the direct argument of an
 * owner function; anything else fails, whatever it is.
 *
 * Which files: every client file that calls the cost-library or cost-item
 * routes, plus every file that receives a `LibraryPickItem` (found by
 * discovery, not a list).
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import {
  PRICE_HIDDEN_LABEL,
  formatCostItemRate,
  isRateHidden,
  rateAmount,
  rateInputValue,
  visibleRate,
} from "@/lib/pricing/cost-item-rate";

const ROOT = path.resolve(__dirname, "../../..");
const SCAN_DIRS = ["app", "components"];
const ROUTE_USE = /["'`]\/api\/cost-(?:libraries|items)\b/;
const PICK_TYPE = /\bLibraryPickItem\b/;

/** The owner's functions: the only places a server rate may go. */
const OWNER_CALL =
  /\b(?:formatCostItemRate|rateInputValue|rateAmount|isRateHidden|visibleRate)\(\s*$/;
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
 * owner function. In a route-using file every `x.rate` read counts (bar local
 * text state); in a file that only receives a LibraryPickItem, reads off the
 * variables declared with that type count.
 */
export function rateReadsOutsideOwner(
  source: string,
  { routeUser }: { routeUser: boolean },
): string[] {
  const pickVars = new Set(
    [...source.matchAll(/\b([A-Za-z_$][\w$]*)\s*:\s*LibraryPickItem\b/g)].map(
      (m) => m[1],
    ),
  );
  const lines = source.split("\n");
  const hits: string[] = [];
  const read = /\b([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\.rate\b/g;
  for (const m of source.matchAll(read)) {
    const base = m[1];
    const counts = routeUser ? !LOCAL_TEXT_STATE.has(base) : pickVars.has(base);
    if (!counts) continue;
    const start = m.index ?? 0;
    const end = start + m[0].length;
    const before = source.slice(Math.max(0, start - 40), start);
    const after = source.slice(end, end + 3);
    const direct = OWNER_CALL.test(before) && /^\s*[,)]/.test(after);
    if (!direct) {
      const line = source.slice(0, start).split("\n").length;
      hits.push(`${line}: ${lines[line - 1].trim()}`);
    }
  }
  // A destructured or bracket read never goes straight into an owner
  // function, so in these files it is refused outright:
  // `const { rate } = item`, `({ rate }) =>`, `item["rate"]`.
  const indirect =
    /\{[^{}]*\brate\b[^{}]*\}\s*(?:=(?![=>])|\)\s*=>)|\[\s*["'`]rate["'`]\s*\]/g;
  for (const m of source.matchAll(indirect)) {
    const line = source.slice(0, m.index ?? 0).split("\n").length;
    hits.push(`${line}: ${lines[line - 1].trim()}`);
  }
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
    ["parseFloat(itemFormData.rate)", true],
    ['setItemFormData({ category: "", rate: "", unit: "" });', true],
    ["current: { ...row.current, rate: newRate },", true],
    [
      "(picked: LibraryPickItem) => { const rate = visibleRate(picked.rate); }",
      false,
    ],
    ["const x = line.rate * 2;", false],
  ] as const)("allowed: %s passes", (source, routeUser) => {
    expect(rateReadsOutsideOwner(source, { routeUser })).toEqual([]);
  });
});

describe("cost-item-rate owner", () => {
  it("withholds a hidden rate everywhere, never as zero", () => {
    expect(formatCostItemRate(null)).toBe(PRICE_HIDDEN_LABEL);
    expect(formatCostItemRate(undefined, "hr")).toBe(PRICE_HIDDEN_LABEL);
    expect(formatCostItemRate(Number.NaN)).toBe(PRICE_HIDDEN_LABEL);
    expect(isRateHidden(null)).toBe(true);
    expect(visibleRate(null)).toBeNull();
    expect(rateAmount(null)).toBe("");
    expect(rateInputValue(null)).toBe("");
  });

  it("passes a visible rate through, zero included", () => {
    expect(formatCostItemRate(65)).toBe("$65.00");
    expect(formatCostItemRate(65, "hr")).toBe("$65.00/hr");
    expect(formatCostItemRate(0)).toBe("$0.00");
    expect(visibleRate(0)).toBe(0);
    expect(rateAmount(65.5)).toBe("65.50");
    expect(rateInputValue(65)).toBe("65");
  });
});
