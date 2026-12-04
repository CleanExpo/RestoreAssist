/**
 * RA-8910 — static guard tests read source files from disk, so selecting tests
 * by imports misses them. `npm run lint` is what the release gate runs before it
 * calls a reviewer (and what CI's Lint step runs), so it runs them first. This
 * guard keeps that wiring and keeps every guard file collectable.
 *
 * Named limit: a test that reads source from disk is selected only when it is
 * named `*.guard.test.ts(x)` or sits under `app/api/__tests__/`.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, matchesGlob, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = resolve(__dirname, "..", "..");

function guardFiles(dir = repoRoot, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) guardFiles(full, out);
    else if (/\.guard\.test\.tsx?$/.test(entry.name)) {
      out.push(relative(repoRoot, full).split(sep).join("/"));
    }
  }
  return out;
}

describe("npm run lint runs the static guard tests (RA-8910)", () => {
  const { scripts } = JSON.parse(
    readFileSync(join(repoRoot, "package.json"), "utf8"),
  ) as { scripts: Record<string, string> };

  it("lint runs the guard script before ESLint and stops if it fails", () => {
    expect(scripts.lint).toMatch(/^npm run check:static-guards && eslint /);
  });

  // The longer time limit is deliberate: these tests read many source files, and
  // on a loaded machine one that takes 3 s ran past the 20 s default.
  it("the guard script selects both kinds of static guard", () => {
    expect(scripts["check:static-guards"]).toBe(
      "vitest run --config config/vitest.config.js --testTimeout=120000 .guard.test. app/api/__tests__/",
    );
  });

  // A guard file outside the Vitest include list is skipped without a word,
  // here and in CI alike.
  it("every guard test file is one Vitest collects", async () => {
    const config = (
      await import(
        pathToFileURL(join(repoRoot, "config", "vitest.config.js")).href
      )
    ).default as { test: { include: string[]; exclude: string[] } };
    const found = guardFiles();
    expect(found).toContain("app/api/__tests__/body-foreign-ids.guard.test.ts");
    const skipped = found.filter(
      (file) =>
        !config.test.include.some((glob) => matchesGlob(file, glob)) ||
        config.test.exclude.some((glob) => matchesGlob(file, glob)),
    );
    expect(skipped).toEqual([]);
  });
});
