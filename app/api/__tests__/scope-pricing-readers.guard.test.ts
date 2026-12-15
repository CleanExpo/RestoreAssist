/**
 * RA-7664 design guard: who may touch ScopePricingDatabase.
 *
 * The table has no business column; every row mixes every business's Ascora
 * prices. Until it is scoped per business (RA-7664 PR 3), any new code that
 * reads it can expose one business's prices to another. This guard makes a
 * new reader a reviewed decision instead of an accident:
 *
 *   - every file under app/, lib/, components/ or scripts/ that uses the
 *     Prisma accessor `scopePricingDatabase` or the quoted SQL table name
 *     "ScopePricingDatabase" must be listed below with a reason;
 *   - a listed route that serves table values must contain the operator gate
 *     token it names, so removing the gate fails here as well;
 *   - a listing whose file no longer matches fails too, so the list cannot rot.
 *
 * NAMED LIMITS: tests are not scanned (they mock the table). A reader that
 * builds the accessor name dynamically (`prisma[name]`) is not seen. prisma/
 * is not scanned (schema and migrations define the table; they do not serve it).
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = resolve(__dirname, "..", "..", "..");
const ROOTS = ["app", "lib", "components", "scripts"];
const EXTENSIONS = /\.(ts|tsx|js|jsx|mjs|cjs|py|sql)$/;
const PATTERN = /\bscopePricingDatabase\b|"ScopePricingDatabase"/;

type Listing = { reason: string; requires?: string };

const ALLOWED: Record<string, Listing> = {
  "app/api/ascora/pricing-database/route.ts": {
    reason: "Operator-only read and acceptance write (RA-7664 interim).",
    requires: "verifyPlatformSupportOperator(",
  },
  "app/api/analytics/revenue-leakage/route.ts": {
    reason: "Operator-only benchmark read (RA-7664 interim).",
    requires: "verifyPlatformSupportOperator(",
  },
  "app/api/ascora/sync/route.ts": {
    reason: "The writer. Scoping its writes per business is RA-7664 PR 3.",
  },
  "scripts/audit-rls-coverage.ts": {
    reason: "Names the table in the RLS audit list; reads no rows.",
  },
  "scripts/rls-categorise.py": {
    reason: "Names the table in the RLS categoriser; reads no rows.",
  },
  "scripts/prod-drift-fix.sql": {
    reason: "Column-default drift fix; reads no rows.",
  },
};

function walk(dir: string, out: string[]) {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (name === "node_modules" || name === "__tests__" || name.startsWith(".")) continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, out);
    else if (EXTENSIONS.test(name) && !/\.(test|spec)\./.test(name)) out.push(full);
  }
}

export function findTableUsers(root: string): string[] {
  const files: string[] = [];
  for (const r of ROOTS) walk(join(root, r), files);
  return files
    .filter((f) => PATTERN.test(readFileSync(f, "utf8")))
    .map((f) => relative(root, f).split("\\").join("/"))
    .sort();
}

describe("ScopePricingDatabase reader guard (RA-7664)", () => {
  const found = findTableUsers(repoRoot);

  it("finds the known users (positive control: the scan reaches the routes)", () => {
    expect(found).toContain("app/api/ascora/pricing-database/route.ts");
  });

  it("every file that touches the table is listed with a reason", () => {
    const unlisted = found.filter((f) => !(f in ALLOWED));
    expect(
      unlisted,
      "New code reads the shared price table. Gate it to operators or scope it per business, then list it here with a reason (RA-7664).",
    ).toEqual([]);
  });

  it("every listing still matches a file (the list cannot rot)", () => {
    const stale = Object.keys(ALLOWED).filter((f) => !found.includes(f));
    expect(stale).toEqual([]);
  });

  it("listed routes keep their operator gate", () => {
    for (const [file, listing] of Object.entries(ALLOWED)) {
      if (!listing.requires) continue;
      const source = readFileSync(join(repoRoot, file), "utf8");
      expect(source.includes(listing.requires), `${file} must call ${listing.requires}`).toBe(true);
    }
  });
});
