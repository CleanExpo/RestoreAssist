/**
 * Source guard (RA-8604): a test that calls a signing route takes its
 * signature values from ./fixtures, never an inline PNG literal.
 *
 * Twice a placeholder signature in such a test ("AA", a bare PNG header) was
 * refused by the signature format check before it reached the guard the test
 * was written for, so the test failed for the wrong reason or stopped testing
 * its guard. The fixture values are proven by signature-format.test.ts.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();
const SIGNING_ROUTES = [
  "app/api/authority-forms/sign/[token]/route",
  "app/api/authority-forms/[id]/signatures/route",
];

function testFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) testFiles(full, out);
    else if (/\.test\.tsx?$/.test(name)) out.push(full);
  }
  return out;
}

const toPosix = (file: string) => relative(ROOT, file).split(sep).join("/");

/** True when the file imports one of the signing routes, by alias or relatively. */
function importsSigningRoute(file: string, source: string): boolean {
  const rel = toPosix(file);
  return SIGNING_ROUTES.some((route) => {
    if (source.includes(`"@/${route}"`)) return true;
    const routeDir = route.slice(0, route.lastIndexOf("/"));
    return (
      rel.startsWith(`${routeDir}/__tests__/`) && source.includes(`"../route"`)
    );
  });
}

const callers = ["app", "lib"]
  .flatMap((d) => testFiles(join(ROOT, d)))
  .map((file) => ({ file, source: readFileSync(file, "utf8") }))
  .filter(({ file, source }) => importsSigningRoute(file, source));

describe("signing-route tests use the shared signature fixtures (RA-8604)", () => {
  it("finds the tests that call the signing routes (positive control)", () => {
    expect(callers.map(({ file }) => toPosix(file))).toEqual(
      expect.arrayContaining([
        "app/api/authority-forms/sign/[token]/__tests__/post-guards.test.ts",
        "app/api/authority-forms/[id]/signatures/__tests__/route.test.ts",
        "app/api/admin/portal-accounts/[id]/__tests__/revoke-rotate-signing-tokens.test.ts",
      ]),
    );
  });

  it("no such test carries an inline PNG signature literal", () => {
    const offenders = callers
      .filter(({ source }) => source.includes("data:image/png;base64,"))
      .map(({ file }) => toPosix(file));
    expect(offenders).toEqual([]);
  });
});
