/**
 * RA-8960 guard: pulling an email out of free text has one owner,
 * lib/contact-email.ts. A local copy of the old pattern, whose local part
 * allowed only word characters, dots and hyphens, cut `name+tag@...` down to
 * `tag@...` and sent a client's signing request to a stranger's mailbox.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(__dirname, "..", "..");
const SCAN_DIRS = ["app", "components", "lib", "hooks", "packages", "scripts"];
const SKIP_DIRS = new Set(["node_modules", ".next", "dist", "build"]);
const SELF = relative(ROOT, __filename);
const OLD_PATTERN = String.raw`[\w.-]+@`;

function sourceFiles(dir: string, out: string[] = []): string[] {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) sourceFiles(full, out);
    else if (/\.(ts|tsx|js|jsx|mjs|cjs)$/.test(name)) out.push(full);
  }
  return out;
}

describe("free-text email extraction has one owner (RA-8960)", () => {
  it("no source file keeps its own copy of the truncating email pattern", () => {
    const files = SCAN_DIRS.flatMap((d) => sourceFiles(join(ROOT, d)));
    expect(files.length).toBeGreaterThan(100);
    const offenders = files
      .map((f) => relative(ROOT, f))
      .filter((rel) => rel !== SELF)
      .filter((rel) =>
        readFileSync(join(ROOT, rel), "utf8").includes(OLD_PATTERN),
      );
    expect(offenders).toEqual([]);
  });

  it.each([
    "app/api/reports/[id]/authority-forms/route.ts",
    "components/TechnicianInputForm.tsx",
  ])("%s takes the client email from lib/contact-email", (rel) => {
    const src = readFileSync(join(ROOT, rel), "utf8");
    expect(src).toMatch(/from "@\/lib\/contact-email"/);
  });
});
