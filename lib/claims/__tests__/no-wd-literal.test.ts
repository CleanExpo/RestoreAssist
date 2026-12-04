/**
 * RA-8899 spec §23.2: report number prefixes come from the claim profile
 * registry only. A quoted "WD-" (or a bare "WD" default) anywhere else means a
 * writer that numbers every claim as water damage, which is how a forensic
 * clean was numbered WD-2026-328481.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../../..");
const SCAN_DIRS = ["app", "lib", "components", "prisma"];

/** Fixture data that names a sample report, allow-listed by exact path. */
const ALLOWED = new Set([
  "lib/claims/claim-profiles.ts",
  "lib/data.ts",
  "prisma/seed-demo-inspection.ts",
]);

const QUOTED_WD = /["'`]WD(?:-|["'`])/;

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "__tests__" || name.startsWith("."))
      continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(name) && !/\.(test|spec)\.tsx?$/.test(name))
      out.push(full);
  }
}

describe("no hard-coded WD report number outside the registry", () => {
  it("finds no quoted WD- literal in app, lib, components or prisma", () => {
    const files: string[] = [];
    for (const dir of SCAN_DIRS) walk(path.join(ROOT, dir), files);
    expect(files.length).toBeGreaterThan(100);

    const offenders: string[] = [];
    for (const file of files) {
      const rel = path.relative(ROOT, file).split(path.sep).join("/");
      if (ALLOWED.has(rel)) continue;
      readFileSync(file, "utf8")
        .split("\n")
        .forEach((line, i) => {
          if (QUOTED_WD.test(line)) offenders.push(`${rel}:${i + 1}`);
        });
    }
    expect(offenders).toEqual([]);
  });

  it("the pattern catches the forms it must (positive control)", () => {
    expect(QUOTED_WD.test("const t = `WD-${year}-${ts}`;")).toBe(true);
    expect(QUOTED_WD.test('id: "WD-2025-001",')).toBe(true);
    expect(QUOTED_WD.test('`${report.reportNumber || "WD"} copy`')).toBe(true);
    expect(QUOTED_WD.test('const prefix = reportNumberPrefix(x); // WD')).toBe(
      false,
    );
  });
});
