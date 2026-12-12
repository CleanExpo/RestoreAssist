/**
 * RA-8602: a cost-library rate can arrive as null (hidden from a technician).
 * Screens that formatted `rate` themselves crashed on it (`null.toFixed`) or
 * treated it as $0. The rule has one owner, `lib/pricing/cost-item-rate.ts`.
 *
 * This guard finds every client file that calls the cost-library or cost-item
 * routes (by discovery, not a list) and fails if it formats a rate directly.
 */
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

import {
  PRICE_HIDDEN_LABEL,
  formatCostItemRate,
  isRateHidden,
} from "@/lib/pricing/cost-item-rate";

const ROOT = path.resolve(__dirname, "../../..");
const SCAN_DIRS = ["app", "components"];
const ROUTE_USE = /["'`]\/api\/cost-(?:libraries|items)\b/;
/** Formatting a rate without the owner: `x.rate.toFixed(`, `rate.toString()`, `parseFloat(...rate)`. */
const DIRECT_RATE_FORMAT =
  /\brate\s*\.\s*(?:toFixed|toString|toLocaleString)\s*\(/;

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

/** Lines in `source` that format a rate without the owner. */
export function directRateFormats(source: string): string[] {
  return source
    .split("\n")
    .map((line, i) => ({ line: line.trim(), n: i + 1 }))
    .filter(({ line }) => DIRECT_RATE_FORMAT.test(line))
    .map(({ line, n }) => `${n}: ${line}`);
}

describe("cost-library rate display (RA-8602)", () => {
  it("finds the screens that use the cost-library routes (discovery works)", () => {
    const users = SCAN_DIRS.flatMap((d) => walk(path.join(ROOT, d))).filter(
      (f) => ROUTE_USE.test(readFileSync(f, "utf8")),
    );
    const rel = users.map((f) => path.relative(ROOT, f)).sort();
    expect(rel).toEqual(
      expect.arrayContaining([
        "app/dashboard/cost-libraries/page.tsx",
        "components/estimation/LineItemLibraryPicker.tsx",
      ]),
    );
  });

  it("no screen that uses the cost-library routes formats a rate itself", () => {
    const offenders = SCAN_DIRS.flatMap((d) => walk(path.join(ROOT, d)))
      .filter((f) => ROUTE_USE.test(readFileSync(f, "utf8")))
      .flatMap((f) =>
        directRateFormats(readFileSync(f, "utf8")).map(
          (hit) => `${path.relative(ROOT, f)}:${hit}`,
        ),
      );
    expect(offenders).toEqual([]);
  });

  it("the detector fires on a planted direct format (positive control)", () => {
    expect(
      directRateFormats("  ${item.rate.toFixed(2)}/{item.unit}"),
    ).toHaveLength(1);
    expect(directRateFormats("rate: item.rate.toString(),")).toHaveLength(1);
    expect(
      directRateFormats("formatCostItemRate(item.rate, item.unit)"),
    ).toHaveLength(0);
  });
});

describe("formatCostItemRate", () => {
  it("shows a hidden rate as Price hidden, never as a number", () => {
    expect(formatCostItemRate(null)).toBe(PRICE_HIDDEN_LABEL);
    expect(formatCostItemRate(undefined, "hr")).toBe(PRICE_HIDDEN_LABEL);
    expect(formatCostItemRate(Number.NaN)).toBe(PRICE_HIDDEN_LABEL);
    expect(isRateHidden(null)).toBe(true);
  });

  it("formats a visible rate, with and without a unit", () => {
    expect(formatCostItemRate(65)).toBe("$65.00");
    expect(formatCostItemRate(65, "hr")).toBe("$65.00/hr");
    expect(formatCostItemRate(0)).toBe("$0.00");
    expect(isRateHidden(0)).toBe(false);
  });
});
